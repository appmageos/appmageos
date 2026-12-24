import { readFile, writeFile, mkdir, unlink } from 'fs/promises';
import { CONTROL_CHANNEL_TEXT, controlChannelCode, controlChannelText } from '../../client/core/ControlChannel.js';
import { existsSync } from 'fs';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { dirname } from 'path';
import { resolveBuildDefaultPortalUrl, reachableFromHere } from './portalUrlDefaults.js';
import { MeshInspector } from '../mesh/MeshInspector.js';
import { appmageStateDir } from '../helpers/user-data-paths.js';
import { MACHINE_REMOVED_PATH, dropRemovedEnrollment, giveUpEnrollment } from '../helpers/machine-enrollment.js';

const getUid = () => (typeof process.getuid === 'function' ? process.getuid() : 1000);
/**
 * Where one OS user's view of the machine's enrolment lives, inside `dir`. In a session that is the
 * session's own state folder (sessionEnrollmentPaths: inside the person's home since 0.3); first-boot
 * provisioning, which runs before any login, writes into the account's /var store from the resolver
 * and the files move into the home at the first login (user-home-persistence.md section 1b).
 */
export const enrollmentPathsIn = (dir) => ({
  dir,
  agentConfig: `${dir}/agent-config.json`,
  // protected-place: `dir` comes from the registry (sessionEnrollmentPaths) or is root's own at first boot
  agentToken: `${dir}/agent-token`,
  machineAccount: `${dir}/machine-account.json`
});
export const sessionEnrollmentPaths = () => enrollmentPathsIn(appmageStateDir());
const AGENT_CONFIG_PATH     = sessionEnrollmentPaths().agentConfig;
const AGENT_TOKEN_PATH      = sessionEnrollmentPaths().agentToken;
// Which account this computer joined, as the person saw it (name/e-mail), so Settings and Quick
// Settings can say "joined to <account>" while nobody is signed in to it here.
const MACHINE_ACCOUNT_PATH  = sessionEnrollmentPaths().machineAccount;
// A leave the portal has not heard of yet (it was unreachable): this computer tells it later.
const PORTAL_LEAVE_PENDING_PATH = `${appmageStateDir()}/portal-leave-pending.json`;
// Enrolments the portal made that were never applied here, still to give back (a list: never
// mixed with, or overwriting, a pending leave of the computer's own enrolment).
const PORTAL_RELEASE_PENDING_PATH = `${appmageStateDir()}/portal-release-pending.json`;
// The computer's own enrolment as Root1 keeps it for every person (machine_agent.py PUBLIC):
// machine and account, never a token. One computer, one account (§21 #4).
const MACHINE_ENROLLMENT_PATH = '/var/lib/appmage/machine-enrollment.json';
const PORTAL_LEAVE_RETRY_MS = 10 * 60_000;
const ROOTCTL = '/usr/lib/appmage/appmage-rootctl';
const execFileAsync = promisify(execFile);

// AppMageOS only knows the OSPortal URL. OSPortal returns the AgentManager endpoint during
// enrollment so endpoint ownership stays centralized; the mesh registers over that agent link.
const BUILD_DEFAULT_PORTAL_URL = resolveBuildDefaultPortalUrl();

/**
 * The machine agent's config for a portal enrolment body (`cfg`, from POST /public/machine/enroll or
 * an account sign-in join) reached through portal `base`. One shape for every enrolment path.
 */
export function agentConfigFor(cfg, base, enrolledAt = new Date().toISOString()) {
  const agentManagerUrl = reachableFromHere(cfg.agentManagerUrl, base);
  return { machineId: cfg.machineId, subscriptionId: cfg.subscriptionId, agentManagerUrl, portalUrl: base, enrolledAt };
}

/** What the quick menu and Settings say about the portal link (one wording for both). */
export function portalLinkLabel(enrolled, link) {
  if (!enrolled) return 'Not joined';
  if (link?.up) return 'Connected';
  if (link?.state === 'rejected') return 'Joined, the portal refused this computer';
  if (link?.state === 'offline') return link.code === 'network-sign-in' ? 'Joined, network needs sign-in' : 'Joined, no internet';
  if (link?.state === 'awaiting-ack' || link?.state === 'connecting') return 'Joined, waiting for the portal';
  return "Joined, can't reach the portal";
}

/**
 * OSSupernet (enrolment, portal link and the mesh status) Service
 *
 * getPortalUrl() below is the ONE place in AppMageOS the OSPortal URL is
 * ever resolved — see project/docs/architecture/specs/osportal-url-resolution.md.
 * Nothing else may hardcode, independently re-derive, or read the
 * underlying env vars directly; every other component either calls this
 * method or receives an already-resolved value from something that did.
 *
 * Resolved in priority order:
 *   1. User-saved override in OSConfigurationService ("supernet" settings group)
 *   2. APPMAGE_PORTAL_URL env var (set by OS image build / cloud-init)
 *   3. Build-time constant: https://os.appmage.online
 *
 * This means for official AppMageOS builds, the user only needs to enter a
 * joining key — the portal URL is already known. Self-hosted deployments
 * override via the "Advanced" toggle in Settings → Pro Account, or via
 * APPMAGE_PORTAL_URL in cloud-init / kickstart.
 *
 * Enrollment flow:
 *   1. UI calls SupernetRpc.attachWithKey({ joiningKey, portalUrl? })
 *   2. portalUrl defaults to the configured value if not provided
 *   3. POST /public/machine/enroll  (public, joining-key authenticated)
 *   4. Persist machineId + agentToken + agentManagerUrl to /var/lib/appmage/
 *   5. Signal AgentConnectionService to connect; joining turns the mesh on (Root1 mesh reconcile)
 *      and meshd registers over the agent link with no key (appmage-mesh-network.md §5.3)
 */
const AGENT_LINK_POLL_MS = 3000;

/** Why the portal did not take a machine's own leave: the words Settings shows. */
export function portalLeaveReason(outcome) {
  if (outcome?.reason === 'unreachable') return `the portal could not be reached (${outcome.error || 'no answer'})`;
  if (outcome?.reason === 'unsupported') return 'this portal does not take a leave from the computer itself yet';
  if (outcome?.reason === 'token-refused') return "the portal no longer accepts this computer's own key";
  if (outcome?.reason === 'no-token') return "this computer's own key is missing";
  return outcome?.error || 'the portal refused';
}

export default class OSSupernet {
  constructor(appServer, config) {
    this.appServer      = appServer;
    this.config         = config;
    this.paths          = { agentConfig: AGENT_CONFIG_PATH, agentToken: AGENT_TOKEN_PATH,
      machineAccount: MACHINE_ACCOUNT_PATH, portalLeavePending: PORTAL_LEAVE_PENDING_PATH, portalReleasePending: PORTAL_RELEASE_PENDING_PATH, machineEnrollment: MACHINE_ENROLLMENT_PATH, machineRemoved: MACHINE_REMOVED_PATH };
    this.fetchImpl      = null; // tests
    this.account        = null; // { name, email } of the account this computer joined, when known
    this.log            = appServer?.log || console;
    this.enrolled       = false;
    this.machineId      = null;
    this.subscriptionId = null;
    this._configSvc     = null;
    this.mesh           = new MeshInspector({ portalRpc: null }); // §7.6 status only; tests replace it
  }

  async initialize() {
    await this._dropRemovedEnrollment();
    // Load saved enrollment state
    if (existsSync(this.paths.agentConfig)) {
      try {
        const cfg = JSON.parse(await readFile(this.paths.agentConfig, 'utf8'));
        this.enrolled       = true;
        this.machineId      = cfg.machineId;
        this.subscriptionId = cfg.subscriptionId;
      } catch {}
    }
    if (this.enrolled) this.account = await this._readMachineAccount();
    else await this._loadMachineEnrollment();
    this.log.info?.(`OSSupernet: enrolled=${this.enrolled}${this.machineWide ? ' (machine-wide)' : ''} machineId=${this.machineId || '—'}`);
    // A leave the portal didn't hear about yet: tell it now and every ten minutes until it has.
    this.retryPortalLeave().catch(() => {});
    this._portalLeaveTimer = setInterval(() => {
      this.retryPortalLeave().catch(() => {});
      this.retryPortalReleases().catch(() => {});
    }, PORTAL_LEAVE_RETRY_MS);
    this._portalLeaveTimer.unref?.();
    // The machine agent (a separate system service) only marks its OSPortal link in a file; announce
    // changes so the quick menu and Settings never show a stale "Offline" (2026-12-04).
    this._agentLinkTimer = setInterval(() => this._checkAgentLink().catch(() => {}), AGENT_LINK_POLL_MS);
    this._agentLinkTimer.unref?.();
    await this._checkAgentLink().catch(() => {});
  }

  /**
   * §21 #4: the computer is joined even when this person didn't join it. Root1's machine-wide
   * summary says so (another person's join, or one made before this session started); without it
   * a second person was shown "not joined" and their sign-in could ask to join again.
   */
  async _loadMachineEnrollment() {
    if (this.enrolled || !this.paths.machineEnrollment) return false;
    let summary;
    try { summary = JSON.parse(await readFile(this.paths.machineEnrollment, 'utf8')); } catch { return false; }
    if (!summary?.machineId || !summary?.subscriptionId) return false;
    Object.assign(this, { enrolled: true, machineWide: true, machineId: String(summary.machineId), subscriptionId: String(summary.subscriptionId) });
    this.account = await this._readMachineAccount() || (summary.accountName ? { name: String(summary.accountName).slice(0, 120), email: '' } : null);
    return true;
  }

  /** The account removed this computer, or somebody left it here: this session's copy goes too. */
  async _dropRemovedEnrollment() {
    const { agentConfig, machineRemoved } = this.paths;
    const removed = await dropRemovedEnrollment({ agentConfig, files: this._enrollmentFiles(), removedPath: machineRemoved });
    if (!removed || !this.enrolled || this.machineId !== removed) return;
    this.log.info?.(`OSSupernet: machine ${removed} is no longer in its account`);
    this._notJoined();
  }

  _enrollmentFiles() { return [this.paths.agentConfig, this.paths.agentToken, this.paths.machineAccount]; }

  _notJoined() {
    Object.assign(this, { enrolled: false, machineWide: false, machineId: null, subscriptionId: null, account: null });
  }

  async _checkAgentLink() {
    const linked = await this._isAgentConnected();
    const before = this._agentLinked;
    this._agentLinked = linked;
    if (before === undefined || before === linked) return;
    this.log.info?.(`OSSupernet: machine agent link ${linked ? 'up' : 'down'}`);
    if (!linked) await this._dropRemovedEnrollment();
    this.appServer?.io?.emit?.('pro-status-changed', await this.getStatus());
  }

  async destroy() {
    clearInterval(this._agentLinkTimer);
    clearInterval(this._portalLeaveTimer);
  }

  // ── URL resolution ──────────────────────────────────────────────────────────

  /**
   * Resolve the active portal URL. Root1 (appmage_dbus_server.system_config
   * .resolve_portal_url()) is the single source of truth for this across
   * the whole OS -- both this session-layer call and the OS-update engine
   * (which has no user session to ask) resolve through it. There is no
   * per-user variant here anymore: which portal a machine talks to is a
   * machine-level fact (the Settings UI already requires admin elevation
   * to change it), not a per-desktop-account preference. Falls back to
   * the build-time constant only if Root1 itself is unreachable.
   */
  async getPortalUrl() {
    try {
      const { stdout } = await execFileAsync(ROOTCTL, ['system-portal-get'], { timeout: 15_000 });
      const parsed = JSON.parse(stdout.trim());
      if (parsed?.url) return parsed.url;
    } catch (err) {
      this.log.warn?.('OSSupernet: GetPortalUrl failed, falling back to build default:', err.message);
    }
    return BUILD_DEFAULT_PORTAL_URL;
  }

  async _getSupernetConfig() {
    try {
      const svc = await this._getConfigSvc();
      // getSettings resolves system defaults → user overrides
      return await svc.getSettings('supernet') || {};
    } catch {
      return {};
    }
  }

  async _getConfigSvc() {
    if (!this._configSvc) {
      this._configSvc = await this.appServer.getService('OSConfigurationService');
    }
    return this._configSvc;
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  /**
   * Full enrollment status including the resolved portal URL.
   */
  /**
   * @param {{ withMeshPeers?: boolean }} [opts] withMeshPeers: also return meshd's peers reply as
   *   `meshPeers` (the devices list needs it; one meshd round trip instead of two, review L6)
   */
  async getStatus({ withMeshPeers = false } = {}) {
    if (!this.enrolled) await this._loadMachineEnrollment();
    const portalUrl = await this.getPortalUrl().catch(() => BUILD_DEFAULT_PORTAL_URL);
    const link = this.enrolled ? await this._agentLink() : { up: false, state: 'down', reason: null };
    const agentConnected = !!link.up;
    const { state: supernet, peers: meshPeers } = await this._meshSnapshot();
    return {
      enrolled:       this.enrolled,
      machineId:      this.machineId,
      subscriptionId: this.subscriptionId,
      // The account it joined, as the person saw it (null when it joined before this was kept).
      account:        this.enrolled ? this.account : null,
      // A leave the portal still has to hear about (it was unreachable when this computer left).
      portalLeavePending: !this.enrolled && await this._hasPendingPortalLeave(),
      portalUrl,
      isDefaultUrl:   portalUrl === BUILD_DEFAULT_PORTAL_URL,
      // Connected only while the portal acknowledges heartbeats; otherwise why not (2026-12-07:
      // the quick menu said "connected" while the agent talked to the wrong deployment).
      agentConnected,
      // Why not is a cause code and its plain words (client/core/ControlChannel.js), never a close
      // code or a raw error; `nextAttemptAt` is the next automatic try, null while offline.
      agentLink: {
        state: link.state || 'down',
        label: portalLinkLabel(this.enrolled, link),
        code: this.enrolled && !agentConnected ? controlChannelCode(link) : null,
        reason: this.enrolled && !agentConnected ? CONTROL_CHANNEL_TEXT[controlChannelCode(link)] : null,
        nextAttemptAt: agentConnected ? null : (link.nextAttemptAt || null),
        agentManagerUrl: link.agentManagerUrl || null,
        lastAckAt: link.lastAckAt || null
      },
      // Remote desktop is carried by WebRTC through the OSPortal control
      // channel. The mesh is independent of it.
      remoteAccessEnabled: this.enrolled && agentConnected,
      // The mesh status object (appmage-mesh-network.md §7.6), or meshd's MESH_OFF /
      // MESH_UNAVAILABLE reply when it is not running or not readable.
      supernet,
      features: {
        remoteAccess: this.enrolled && agentConnected,
        supernet: this.enrolled && meshCarriesTraffic(supernet)
      },
      ...(withMeshPeers ? { meshPeers } : {}),
    };
  }

  /**
   * Override the portal URL. Persisted by Root1
   * (/var/lib/appmage/config/portal-url-override.json), machine-wide,
   * survives reboots. Pass null/empty to revert to the build-time
   * default. Root1's SetPortalUrl requires admin (polkit auth_admin) --
   * this call will reject if the caller can't elevate, exactly like the
   * Settings UI's existing elevation prompt for this action.
   */
  async setPortalUrl(url) {
    // Enrollment persists the AgentManager endpoint as returned by the
    // currently-enrolled portal (see attachWithKey). Changing the portal URL
    // out from under an active enrollment would leave those endpoints
    // pointing at the wrong deployment, so the override is locked until the
    // user detaches.
    if (this.enrolled) {
      throw Object.assign(new Error('Leave the account first to change the portal (Settings › Portal Connection › Leave the account).'), { code: 'ACCOUNT_JOINED' });
    }
    if (url) {
      await this.validatePortalUrl(url);
    }
    // Through the session agent's administrator window: Root1's authorization table. A direct
    // `appmage-rootctl system-portal-set` from this system-manager service has no logind
    // session or polkit agent, so it could never prompt and was always refused (2026-12-07).
    await this._rootAdmin(['system-portal-set', url || ''], 'Changing the portal');
  }

  /** An administrator-gated Root1 call through the session agent (Root1ClientService). */
  async _rootAdmin(args, domain) {
    const root = await this.appServer.getService('Root1ClientService');
    return root.run(args, { timeout: 30_000, domain });
  }

  /**
   * Proves a candidate URL is actually a real OSPortal deployment before
   * it's trusted as the source of enrollment, subsystem, and app-catalog
   * data (installer coexistence work) -- a URL that merely
   * "looks" like an OSPortal (https, responds to GET) is not enough, since
   * setPortalUrl() changes where every subsequent enroll/subsystem/app
   * request in this OS goes. Every real OSPortal deployment must serve
   * GET {url}/public/portal/identity returning
   * { ok: true, product: "osportal", apiVersion: <int> } -- unauthenticated,
   * same public/ namespace convention as /public/machine/enroll above.
   * Any other shape, status, or a network failure is a clean rejection,
   * never silently trusted.
   */
  async validatePortalUrl(url) {
    const base = String(url).replace(/\/$/, '');
    let resp;
    try {
      resp = await fetch(`${base}/public/portal/identity`, {
        method: 'GET',
        signal: AbortSignal.timeout(10_000)
      });
    } catch (err) {
      throw new Error(`Could not reach ${base}: ${err.message}`);
    }
    if (!resp.ok) {
      throw new Error(`${base} did not respond as an AppMage Account server (HTTP ${resp.status}).`);
    }
    let body;
    try {
      body = await resp.json();
    } catch {
      throw new Error(`${base} did not return a valid AppMage Account identity response.`);
    }
    if (body?.ok !== true || body?.product !== 'osportal' || typeof body?.apiVersion !== 'number') {
      throw new Error(`${base} is not a recognized AppMage Account server.`);
    }
    return { ok: true, apiVersion: body.apiVersion };
  }

  /**
   * Enroll this machine with OSPortal using a joining key.
   *
   * @param {string} joiningKey      - Crockford Base32 key (XXXXX-XXXXX-XXXXX-XXXXX)
   * @param {string|null} portalUrl  - Override URL, or null to use the build default
   */
  async attachWithKey(joiningKey, portalUrl = null) {
    if (this.enrolled) throw new Error('Already enrolled. Detach first.');

    // Resolve URL — user-provided override beats configured default
    const base = (portalUrl || await this.getPortalUrl()).replace(/\/$/, '');
    const url = `${base}/public/machine/enroll`;
    this.log.info?.(`OSSupernet: enrolling portal=${base} URL=${url}`);

    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: joiningKey })
    });

    this.log.info?.(`OSSupernet: fetch response status=${resp.status}`);

    if (!resp.ok) {
      const err = await resp.text().catch(() => resp.statusText);
      throw new Error(`Enrollment failed (${resp.status}): ${err}`);
    }

    const raw = await resp.json();
    const cfg = raw.result || raw;
    if (cfg.ok === false) throw new Error(cfg.message || cfg.error || 'Enrollment failed');
    return this.attachWithEnrollment(cfg, base);
  }

  /**
   * Apply an enrolment the portal already made: from a joining key (attachWithKey) or from the
   * AppMage account sign-in with "join this computer" (AppMageAccountService), which needs
   * no key. `cfg` is the portal's enrolment body; `base` the portal it came from.
   */
  async attachWithEnrollment(cfg, base, { account = null, viaInstall = false } = {}) {
    if (this.enrolled) throw new Error('Already enrolled. Detach first.');
    if (!cfg?.machineId || !cfg?.agentToken) throw new Error('The enrolment is incomplete.');
    base = String(base || await this.getPortalUrl()).replace(/\/$/, '');
    const { machineId, subscriptionId, agentToken } = cfg;

    // In development mode, loopback references point where this machine reached the portal.
    const config = agentConfigFor(cfg, base);

    // Persist enrollment state
    await mkdir(appmageStateDir(), { recursive: true, mode: 0o700 });
    // Shown to every person on this computer (Root1's machine-wide summary): the account's name.
    config.accountName = String(account?.name || account?.email || '').slice(0, 120) || null;
    const agentConfig = JSON.stringify(config, null, 2);
    await writeFile(this.paths.agentConfig, agentConfig);
    await writeFile(this.paths.agentToken, agentToken, { mode: 0o600 });
    await this.rememberAccount(account);
    // Joining is an administrator's decision: through the session agent and its administrator
    // window to Root1 (org.appmage.account.manage-machine), never a direct polkit check, which
    // can't prompt from this service (helpers/machine-account-admin.js). viaInstall: the installed
    // system's first join, which Root1 accepts only with the installer's one-time approval
    // (remote-agent-enroll-install, machine_agent.enroll_install).
    try {
      await this._rootAdmin([viaInstall ? 'remote-agent-enroll-install' : 'remote-agent-enroll', agentConfig, String(agentToken)], 'Joining this computer');
    } catch (error) {
      // Not joined here: nothing of the enrolment stays behind (a later start would read it as joined).
      for (const file of [this.paths.agentConfig, this.paths.agentToken, this.paths.machineAccount]) await unlink(file).catch(() => {});
      this.account = null;
      throw error;
    }

    this.enrolled       = true;
    this.machineId      = machineId;
    this.subscriptionId = subscriptionId;

    // Kick AgentConnectionService to start connecting immediately
    let agentSvc = null;
    try {
      const p = this.appServer.getService('AgentConnectionService');
      agentSvc = (p && typeof p.then === 'function') ? await p : p;
    } catch (err) {
      // ignore
    }
    if (agentSvc) {
      agentSvc.initialize().catch(err =>
        this.log.warn?.('AgentConnectionService restart failed:', err.message)
      );
    }

    this.log.info?.(`OSSupernet: enrolled as machineId=${machineId}`);
    // Every join says so, not only Settings' (SupernetRpc): the installer's carried join ran here at
    // first login and Quick Settings kept "Not joined" from before it (0.3.0 test laptop, 2026-12-18).
    Promise.resolve(this.getStatus()).then((status) => this.appServer?.io?.emit?.('pro-status-changed', status))
      .catch((error) => this.log.warn?.('OSSupernet: status after joining not sent', { error: error?.message }));
    return { ok: true, machineId, portalUrl: base };
  }

  /**
   * Remember which account this computer joined (name and e-mail as the sign-in returned them), so
   * "joined to <account>" can be said while nobody is signed in to it here. Not a secret.
   */
  async rememberAccount(account) {
    const name = String(account?.name || '').slice(0, 120);
    const email = String(account?.email || '').slice(0, 200);
    if (!name && !email) return;
    this.account = { name, email };
    await writeFile(this.paths.machineAccount, JSON.stringify({ ...this.account, subscriptionId: this.subscriptionId || account?.subscriptionId || null }), { mode: 0o600 })
      .catch((err) => this.log.warn?.(`OSSupernet: could not keep the account name: ${err.message}`));
  }

  async _readMachineAccount() {
    try {
      const a = JSON.parse(await readFile(this.paths.machineAccount, 'utf8'));
      return a?.name || a?.email ? { name: String(a.name || ''), email: String(a.email || '') } : null;
    } catch { return null; }
  }

  fetch(url, init) { return (this.fetchImpl || fetch)(url, { ...init, signal: AbortSignal.timeout(15_000) }); }

  /**
   * Tell the portal this computer leaves its account, as the computer itself: its own agent token
   * (POST /public/machine/leave). Needs nobody signed in to the account here. Never throws:
   * { ok, reason?: 'unreachable'|'unsupported'|'token-refused'|'no-token'|'refused', error? }.
   */
  async leavePortal({ portalUrl = null, agentToken = null } = {}) {
    let token = agentToken;
    if (!token) token = await readFile(this.paths.agentToken, 'utf8').then((t) => t.trim()).catch(() => '');
    if (!token) return { ok: false, reason: 'no-token' };
    const base = String(portalUrl || await this._enrolledPortalUrl()).replace(/\/+$/, '');
    let resp;
    try {
      resp = await this.fetch(`${base}/public/machine/leave`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    } catch (err) {
      return { ok: false, reason: 'unreachable', error: err.message, portalUrl: base };
    }
    const body = await resp.json().catch(() => null);
    if (resp.ok && body?.ok) return { ok: true, alreadyReleased: Boolean(body.alreadyReleased), portalUrl: base };
    if (resp.status === 404) return { ok: false, reason: 'unsupported', status: 404, portalUrl: base };
    if (resp.status === 401 || resp.status === 403) return { ok: false, reason: 'token-refused', status: resp.status, portalUrl: base };
    if (resp.status >= 500) return { ok: false, reason: 'unreachable', status: resp.status, error: `HTTP ${resp.status}`, portalUrl: base };
    return { ok: false, reason: 'refused', status: resp.status, error: body?.message || body?.error || `HTTP ${resp.status}`, portalUrl: base };
  }

  /** The portal this computer enrolled with (agent-config), else the configured one. */
  async _enrolledPortalUrl() {
    try {
      const cfg = JSON.parse(await readFile(this.paths.agentConfig, 'utf8'));
      if (cfg?.portalUrl) return cfg.portalUrl;
    } catch { /* none */ }
    return this.getPortalUrl();
  }

  /**
   * The portal enrolled this computer but it could not be applied here (Root1 refused or never
   * answered): give the seat, the machine record and its mesh key back at once, as the machine
   * itself (POST /public/machine/leave with the enrolment's own agent token), so a failed join
   * never leaves a ghost computer in the account. Unreachable: kept and retried like any leave.
   */
  async releaseUnappliedEnrollment(cfg, base) {
    const portalUrl = String(base || await this.getPortalUrl()).replace(/\/+$/, '');
    const outcome = await this.leavePortal({ portalUrl, agentToken: cfg?.agentToken });
    if (outcome.ok) {
      this.log.info?.(`OSSupernet: the enrolment that could not be applied here was released (machine ${cfg?.machineId})`);
      return { ok: true, released: true };
    }
    if (outcome.reason === 'unreachable' || outcome.reason === 'unsupported') {
      const pending = await this._pendingReleases();
      pending.push({ portalUrl, machineId: cfg?.machineId || null, subscriptionId: cfg?.subscriptionId || null,
        agentToken: cfg.agentToken, reason: 'join-not-applied', savedAt: new Date().toISOString() });
      await this._savePendingReleases(pending).catch(() => {});
      return { ok: false, released: false, pending: true };
    }
    this.log.warn?.(`OSSupernet: the unapplied enrolment of machine ${cfg?.machineId} was not released (${portalLeaveReason(outcome)})`);
    return { ok: false, released: false, pending: false };
  }

  async _pendingReleases() {
    try {
      const list = JSON.parse(await readFile(this.paths.portalReleasePending, 'utf8'));
      return Array.isArray(list) ? list.filter((x) => x && x.agentToken) : [];
    } catch { return []; }
  }

  async _savePendingReleases(list) {
    if (!list.length) return unlink(this.paths.portalReleasePending).catch(() => {});
    return writeFile(this.paths.portalReleasePending, JSON.stringify(list.slice(-20)), { mode: 0o600 });
  }

  /** Give back the enrolments still pending; keeps only those the portal hasn't heard yet. */
  async retryPortalReleases() {
    const pending = await this._pendingReleases();
    if (!pending.length) return { pending: 0 };
    const keep = [];
    for (const item of pending) {
      const outcome = await this.leavePortal({ portalUrl: item.portalUrl, agentToken: item.agentToken });
      if (outcome.ok) this.log.info?.(`OSSupernet: the enrolment that could not be applied here was released (machine ${item.machineId})`);
      else if (outcome.reason === 'unreachable' || outcome.reason === 'unsupported') keep.push(item);
      else this.log.warn?.(`OSSupernet: the portal refused releasing machine ${item.machineId} (${portalLeaveReason(outcome)})`);
    }
    await this._savePendingReleases(keep);
    return { pending: keep.length };
  }

  async _hasPendingPortalLeave() {
    return readFile(this.paths.portalLeavePending, 'utf8').then(() => true, () => false);
  }

  /**
   * Leaving happened here, but the portal didn't hear it (unreachable, or an older portal): keep
   * what is needed to tell it later (0600, the computer's own key and nothing else), and try again.
   */
  async _savePendingPortalLeave({ portalUrl, agentToken, reason }) {
    if (!agentToken) return false;
    await writeFile(this.paths.portalLeavePending, JSON.stringify({ portalUrl, machineId: this.machineId, subscriptionId: this.subscriptionId,
      agentToken, reason: reason || null, savedAt: new Date().toISOString() }), { mode: 0o600 });
    return true;
  }

  /** Tell the portal about a leave it missed. Ends the retries once it has heard (or never will). */
  async retryPortalLeave() {
    let pending;
    try { pending = JSON.parse(await readFile(this.paths.portalLeavePending, 'utf8')); } catch { return { ok: true, pending: false }; }
    const outcome = await this.leavePortal({ portalUrl: pending.portalUrl, agentToken: pending.agentToken });
    if (outcome.ok || outcome.reason === 'token-refused' || outcome.reason === 'refused') {
      await unlink(this.paths.portalLeavePending).catch(() => {});
      if (outcome.ok) this.log.info?.(`OSSupernet: the portal now knows machine ${pending.machineId} left its account`);
      else this.log.warn?.(`OSSupernet: the portal refused the late leave of machine ${pending.machineId} (${portalLeaveReason(outcome)}); remove it on the portal's Machines page`);
      return { ok: outcome.ok, pending: false, outcome };
    }
    this.log.info?.(`OSSupernet: the portal still hasn't heard machine ${pending.machineId} left (${portalLeaveReason(outcome)}); trying again later`);
    return { ok: false, pending: true, outcome };
  }

  /**
   * Leave the account here: the machine agent's enrolment cleared (Root1, with the administrator's
   * approval; Root1 also turns the mesh off), and the enrolment files removed. Does NOT tell the portal (see
   * leavePortal); `pendingPortalLeave` keeps what is needed to tell it later. Every step that
   * fails is logged and returned in `problems`, never swallowed.
   */
  async detach(options = {}) {
    const { disconnectAgent = true, pendingPortalLeave = null } = options;
    if (!this.enrolled) throw Object.assign(new Error("This computer isn't joined to an account."), { code: 'ACCOUNT_NOT_JOINED' });
    const started = Date.now();
    const problems = [];
    if (pendingPortalLeave) {
      const agentToken = await readFile(this.paths.agentToken, 'utf8').then((t) => t.trim()).catch(() => '');
      const saved = await this._savePendingPortalLeave({ ...pendingPortalLeave, agentToken })
        .catch((err) => { problems.push(`could not keep the leave for the portal: ${err.message}`); return false; });
      if (!saved && agentToken === '') problems.push("this computer's own key was missing, so the portal can't be told later");
    }
    problems.push(...await giveUpEnrollment({
      clearRoot: () => this._rootAdmin(['remote-agent-clear'], 'Leaving the account'),
      files: this._enrollmentFiles()
    }));
    this._notJoined();
    if (disconnectAgent) {
      const agentSvc = await this._getAgentService();
      agentSvc?.disconnect?.({ reconnect: false });
    }
    if (problems.length) this.log.warn?.(`OSSupernet: left the account here in ${Date.now() - started} ms, with problems: ${problems.join('; ')}`);
    else this.log.info?.(`OSSupernet: detached in ${Date.now() - started} ms`);
    return { ok: true, problems };
  }

  async _isAgentConnected() {
    return !!(await this._agentLink()).up;
  }

  /**
   * "Try again": wakes the control channel in the process that holds it. Nothing is tried without
   * internet. Safe to repeat: that process shares and limits the tries. `opened`: a view showing the
   * link was opened, which tries at most every 15 s.
   * { result: connected | trying | offline | failed | lost | agent-down | not-joined, message, status }
   */
  async retryLink({ opened = false } = {}) {
    if (!this.enrolled) await this._loadMachineEnrollment();
    let result = 'not-joined';
    if (this.enrolled) {
      const svc = await this._getAgentService();
      result = svc?.retryNow ? (await svc.retryNow({ opened })).result : 'agent-down';
    }
    const status = await this.getStatus();
    if (status.agentConnected) result = 'connected';
    const message = result === 'connected' ? 'The control channel is connected.'
      : result === 'not-joined' ? "This computer isn't joined to an account."
        : result === 'agent-down' ? CONTROL_CHANNEL_TEXT['agent-down']
          : controlChannelText(status.agentLink);
    return { result, message, status };
  }

  /** The machine agent's portal link: { up, state, reason, agentManagerUrl, lastAckAt }. */
  async _agentLink() {
    try {
      const svc = await this.appServer.getService('AgentConnectionService');
      if (typeof svc?.getLinkStatus === 'function') return await svc.getLinkStatus();
      return { up: false, state: 'down', reason: 'The machine agent is not running' };
    } catch (err) {
      return { up: false, state: 'down', reason: err?.message || 'The machine agent is not running' };
    }
  }

  async _getAgentService() {
    try {
      const svc = this.appServer.getService('AgentConnectionService');
      return (svc && typeof svc.then === 'function') ? await svc : svc;
    } catch {
      return null;
    }
  }

  /** appmage-meshd's peer list (the same reply as MeshRpc.peers). */
  async meshPeers() { return this.mesh.peers(); }

  /** The mesh status object (§7.6); never throws. */
  async _meshStatus() { return (await this._meshSnapshot()).state; }

  /** The §7.6 object and meshd's peers reply (null when not asked or unreadable); never throws. */
  async _meshSnapshot() {
    try {
      if (typeof this.mesh.snapshot === 'function') return await this.mesh.snapshot();
      return { state: await this.mesh.state(), peers: null };
    } catch (err) {
      return { state: { ok: false, code: 'MESH_UNAVAILABLE', error: err?.message || String(err) }, peers: null };
    }
  }
}

/** True when the mesh carries traffic for this computer (connected, or degraded on last-known-good). */
export function meshCarriesTraffic(mesh) {
  return mesh?.ok !== false && (mesh?.state === 'connected' || mesh?.state === 'degraded');
}
