import { BaseService, endsIn, hasEnded, serverSecret } from "../../../../user-session-server/src/runtime-kit/index.js";
import crypto from "crypto";
import net from "net";
import { loadOrCreatePersistentSecret } from "../helpers/persistent-secret.js";
import { noteElevationNeed } from "../helpers/elevation-needs.js";
import { liveAdminPasswordHint } from "../helpers/availability.js";
import { currentTask } from "../helpers/agent-actor.js";
import { agentBehind } from "../helpers/whose-words.js";
import { machineHasPassword, NO_PASSWORD_WORDS } from "../helpers/machine-policy.js";

const TOKEN_VERSION = "elev1";
const DEFAULT_TTL_MS = 15 * 60 * 1000;
/** An approval given to an agent ends sooner, like the one for its own commands (AIAgentService). */
const AGENT_TTL_MS = 5 * 60 * 1000;
const ALLOWED_SCOPES = new Set([
  "app.launch.elevated",
  "settings.system",
  "os.update.apply",
  "app.install",
  "app.remove",
  "service.manage",
  "system.monitor.all",
  "storage.manage",
  "security.manage",
  "interaction.respond",
  "disk.manage",
  "firewall.manage",
  // Declared by DesktopAppRegistryService.js's org.appmage.Installer
  // entry (allowElevatedLaunch/elevatedScopes) for elevating the
  // installer app's own launch -- unrelated to and not used by
  // InstallerRpc's executePlan, which never requests
  // app-level elevation at all (see InstallerRpc.js).
  "installer.execute",
  // The Assistant's run_privileged; a short grant, like sudo's timestamp.
  "agent.run-privileged",
  // Joining this computer to an AppMage Account, its joining key, releasing it and its remote
  // logins (helpers/machine-account-admin.js; Root1 org.appmage.account.manage-machine).
  "account.machine",
  // Turning the mesh on/off and leaving it (MeshRpc; Root1 org.appmage.mesh.manage).
  "mesh.manage",
  // Creating or changing an isolated-egress network (MachinesNetworkRpc.isolate; Root1
  // org.appmage.machines.network): Incus admin work, root-equivalent.
  "machines.network",
  // This computer's recovery key and automatic unlock (DiskProtectionRpc; Root1
  // org.appmage.disk.*): asked for fresh for each action and used once (polkit "never _keep",
  // disk-encryption-and-home-storage.md §5.8).
  "disk.recovery-key"
]);
const SCOPE_TTL_MS = { "agent.run-privileged": 5 * 60 * 1000, "disk.recovery-key": 2 * 60 * 1000 };
// Scopes whose approval covers one action: Root1 uses it up, and the token here is spent with it
// (armOneTimeGrant; disk-encryption-and-home-storage.md §5.8, §13).
const ONE_TIME_SCOPES = new Set(["disk.recovery-key"]);
const ROOT_JOB_SCOPE = "agent.run-privileged";

// A wrong password takes PAM about 15 seconds; Root1 gives up at 25 and the session agent at 35.
const PASSWORD_CHECK_MS = 40_000;
const SESSION_AGENT_SOCKET = process.env.APPMAGE_SESSION_AGENT_SOCKET
  || `${process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`}/appmage/session-agent.sock`;

// Answers of Root1 after which the person may type the password again, by its error name. The code is
// for the dialog, which has the person's own words (DesktopComponentBase).
const TRY_AGAIN = {
  BadSecret: { code: "wrong-password", reason: "Authentication failed." },
  RateLimited: { code: "busy", reason: "A password is already being checked." },
  TooManyAttempts: { code: "too-many-attempts", reason: "Too many attempts." }
};

export default class OSElevationService extends BaseService {
  async initialize() {
    this.identity = await this.appServer.getService("OSIdentityService");
    this.activeElevations = new Map();
    // See OSSessionService's identical comment -- a random in-memory secret
    // here invalidates every already-granted elevation token on each
    // backend restart, same failure mode, same fix.
    this.secret = serverSecret("APPMAGE_OS_ELEVATION_SECRET")
      || loadOrCreatePersistentSecret(this.identity.getDaemonUser().uid, "elevation-secret.key");
  }

  /** One request to the session agent; resolves with its result. */
  notifySessionAgent(request, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(SESSION_AGENT_SOCKET);
      let response = "";
      const timer = setTimeout(() => socket.destroy(new Error("session agent timed out")), timeoutMs);
      socket.setEncoding("utf8");
      socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
      socket.on("data", chunk => { response += chunk; });
      socket.on("end", () => {
        clearTimeout(timer);
        try {
          const result = JSON.parse(response.trim());
          if (!result.ok) throw Object.assign(new Error(result.error || "session agent rejected elevation"), { code: result.code || null });
          resolve(result.result ? JSON.parse(result.result) : null);
        } catch (error) { reject(error); }
      });
      socket.on("error", error => { clearTimeout(timer); reject(error); });
    });
  }

  /** Tell the session agent and Root1 which approvals are still wanted: the rest are closed. This
   * can only close or shorten; an approval is opened by Root1 alone, with the password. */
  async syncSessionAgentGrant(userId) {
    const keep = {};
    for (const item of this.activeElevations.values()) {
      if (item.subjectUserId !== userId || hasEnded(item)) continue;
      for (const scope of item.scopes || []) keep[scope] = Math.max(keep[scope] || 0, item.expiresAt);
    }
    await this.notifySessionAgent(Object.keys(keep).length ? { kind: "revoke", keep } : { kind: "revoke" });
  }

  async getStatus() {
    const user = this.identity.requireCurrentUser();
    return {
      user: {
        userId: user.userId,
        username: user.username,
        roles: user.roles
      },
      canAttemptElevation: this.canAttemptElevation(user),
      passwordless: await this.hasPasswordlessSudo(user)
    };
  }

  async requestElevation({ appId, windowId = null, scopes = [], reason = "", password = null, approvalId = null }) {
    const user = this.identity.requireCurrentUser();
    const normalizedScopes = this.normalizeScopes(scopes);
    if (!this.canAttemptElevation(user)) {
      return {
        granted: false,
        requiresPassword: false,
        reason: "Current user is not an administrator."
      };
    }

    // An account that needs no password still has to see and answer what an agent asks for.
    if (!agentBehind() && await this.hasPasswordlessSudo(user)) {
      return this.grantElevation({ user, appId, windowId, scopes: normalizedScopes, reason, method: "polkit-nopasswd" });
    }

    if (!(await machineHasPassword(this.machinePolicyPath))) return { granted: false, requiresPassword: false, code: "NO_PASSWORD", reason: NO_PASSWORD_WORDS.administrator };

    if (!password) {
      // While trying AppMageOS the prompt says what the live account's password is.
      const livePassword = await liveAdminPasswordHint(user.username, this.availabilityContext || {}).catch(() => null);
      return {
        granted: false,
        requiresPassword: true,
        user: { username: user.username, userId: user.userId },
        scopes: normalizedScopes,
        reason: "Authentication required.",
        ...(livePassword ? { livePassword } : {}),
        ...(await this.opensSeries(normalizedScopes, approvalId) ? { series: true } : {})
      };
    }

    let approval;
    try {
      const digests = normalizedScopes.includes(ROOT_JOB_SCOPE) ? await this.rootJobDigests(approvalId) : null;
      approval = await this.authenticate(password, normalizedScopes, digests);
    } catch (error) {
      const again = TRY_AGAIN[error.code];
      if (again) {
        // Root1 (elevation.py) says how long: "... try again in N seconds."
        const wait = again.code === "too-many-attempts" ? Number(/(\d+) seconds/.exec(error.message)?.[1]) || 0 : 0;
        return { granted: false, requiresPassword: true, ...again, ...(wait ? { retryAfterSeconds: wait } : {}) };
      }
      this.log.error("OSElevationService: administrator approval unavailable:", error.message);
      return { granted: false, requiresPassword: false, reason: "The session privilege agent is unavailable." };
    }
    return this.grantElevation({
      user, appId, windowId, scopes: normalizedScopes, reason, method: "polkit-password",
      until: Math.min(...Object.values(approval?.expiresAt || {}), Infinity)
    });
  }

  /** Root1 checks the password (PAM service "polkit-1") and opens the approval itself; this
   * process only passes both on, and learns until when each scope is open. The password travels in
   * the session agent's socket and a pipe: never an argument, a log line or a D-Bus string. */
  authenticate(password, scopes, digests = null) {
    return this.notifySessionAgent({ kind: "authenticate", password: String(password), scopes, ...(digests ? { digests } : {}) }, PASSWORD_CHECK_MS);
  }

  /** The root jobs an approval covers when the Assistant asks for the password every time, by
   * digest; null when the approval is the short series the person allowed in Settings. */
  async rootJobDigests(approvalId) {
    const assistant = await this.appServer.getService("AIAgentService");
    return assistant.approvedRootJobs(approvalId);
  }

  /** Whether the password opens root commands beyond the one that is asked about: the dialog says so. */
  async opensSeries(scopes, approvalId) {
    if (!scopes.includes(ROOT_JOB_SCOPE)) return false;
    return (await this.rootJobDigests(approvalId).catch(() => null)) === null;
  }

  verifyElevationToken(token, requirement = {}) {
    const active = this._verifyElevationToken(token, requirement);
    // An Assistant RPC call records what it lacked (helpers/elevation-needs.js).
    if (!active) noteElevationNeed(requirement.appId, requirement.scopes);
    return active;
  }

  /** Like verifyElevationToken, but never records an elevation need: for checks the Assistant
   * must not turn into a password request (machine-account-admin.js, a human gate). */
  checkElevationToken(token, requirement = {}) {
    return this._verifyElevationToken(token, requirement);
  }

  /** The live approval a genuine TOKEN stands for, whatever it covers, or null. */
  _activeElevation(token) {
    if (!token || typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) return null;

    const payload = parts[1];
    const signature = parts[2];
    const expected = this.hmac(`${parts[0]}.${payload}`);
    if (signature.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
      return null;
    }

    const elevation = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const active = this.activeElevations.get(elevation.elevationId);
    if (!active || hasEnded(active)) {
      this.activeElevations.delete(elevation.elevationId);
      return null;
    }
    return active;
  }

  /**
   * The person's approval is for what they do themselves. An agent uses only one that was given to it: for a request
   * of its own (giveToAssistant), in the conversation that made it, or one asked for in the very task it does in a window.
   * `shownInWindow`: a window reads for its own display, where the person sees it; that never covers a call of the agent's own.
   */
  coversCaller(active, shownInWindow = false) {
    const agent = agentBehind();
    if (!agent) return true;
    if (agent.by === "page") return shownInWindow || active.agentTask === agent.task;
    const given = active.givenTo?.get(currentTask());
    return Boolean(given) && !hasEnded(given);
  }

  /** The person answered a request with this approval that the conversation or run TASK made (agent-actor.js); no other one may use it. */
  giveToAssistant(elevationId, task, until) {
    const active = this.activeElevations.get(elevationId);
    if (active && task) (active.givenTo ||= new Map()).set(task, until);
  }

  /** Whether the agent behind this call has a live approval of its own for one of SCOPES. */
  agentHolds(scopes) {
    return [...this.activeElevations.values()].some(active => !hasEnded(active) && this.coversCaller(active) && active.scopes.some(scope => scopes.includes(scope)));
  }

  /** Whether an approval for one of SCOPES is open that the agent behind this call was not given. */
  personHolds(scopes) {
    return [...this.activeElevations.values()].some(active => !hasEnded(active) && !this.coversCaller(active) && active.scopes.some(scope => scopes.includes(scope)));
  }

  _verifyElevationToken(token, { appId = null, windowId = null, scopes = [], shownInWindow = false } = {}) {
    const active = this._activeElevation(token);
    if (!active || !this.coversCaller(active, shownInWindow)) return null;
    if (appId && active.appId !== appId) return null;
    if (windowId && active.windowId && active.windowId !== windowId) return null;
    const requiredScopes = this.normalizeScopes(scopes);
    if (!requiredScopes.every(scope => active.scopes.includes(scope))) return null;
    return active;
  }

  /** Spend an approval for a one-time SCOPE on one action: the token stops working here. Root1
   * opened the approval with the password and uses it up with the next matching action.
   * False when TOKEN is not a live approval of SCOPE for APPID. */
  async armOneTimeGrant(token, { appId, scope }) {
    if (!ONE_TIME_SCOPES.has(scope)) return false;
    const elevation = this.checkElevationToken(token, { appId, scopes: [scope] });
    if (!elevation) return false;
    this.activeElevations.delete(elevation.elevationId);
    return true;
  }

  async revokeElevation(elevationId) {
    const user = this.identity.requireCurrentUser();
    const elevation = this.activeElevations.get(elevationId);
    if (!elevation || elevation.subjectUserId !== user.userId) return false;
    this.activeElevations.delete(elevationId);
    await this.syncSessionAgentGrant(user.userId);
    return true;
  }

  async revokeElevationToken(token) {
    const elevation = this._activeElevation(token);
    return elevation ? this.revokeElevation(elevation.elevationId) : false;
  }

  async revokeAllForCurrentUser() {
    const user = this.identity.requireCurrentUser();
    for (const [id, elevation] of this.activeElevations) {
      if (elevation.subjectUserId === user.userId) this.activeElevations.delete(id);
    }
    await this.syncSessionAgentGrant(user.userId);
    return true;
  }

  grantElevation({ user, appId, windowId, scopes, reason, method, until = Infinity }) {
    const now = Date.now();
    const agentTask = agentBehind()?.task || null;
    const lasts = Math.min(until - now, agentTask ? AGENT_TTL_MS : DEFAULT_TTL_MS, ...scopes.map((scope) => SCOPE_TTL_MS[scope] || DEFAULT_TTL_MS));
    const elevation = {
      version: TOKEN_VERSION,
      elevationId: crypto.randomUUID(),
      subjectUserId: user.userId,
      adminUserId: user.userId,
      username: user.username,
      appId: appId || "unknown",
      windowId,
      scopes,
      reason,
      method,
      agentTask,
      issuedAt: now,
      ...endsIn(lasts),
      expiresAt: now + lasts // from the same look at the clock as issuedAt
    };
    const token = this.sign(elevation);
    this.activeElevations.set(elevation.elevationId, elevation);
    return {
      granted: true,
      elevationToken: token,
      elevation
    };
  }

  canAttemptElevation(user) {
    return user.roles?.includes("os:admin") || user.username === "root" || user.uid === 0 || this.identity.isUserInAdminGroup(user.username);
  }

  // A grant is app/scope-bound and must never authenticate a later request
  // from another app. Only an actual uid-0 session is passwordless.
  async hasPasswordlessSudo(user) {
    return user.username === "root" || user.uid === 0;
  }

  normalizeScopes(scopes) {
    const list = Array.isArray(scopes) && scopes.length > 0 ? scopes : ["app.launch.elevated"];
    const normalized = [...new Set(list.map(scope => String(scope)))];
    const invalid = normalized.find(scope => !ALLOWED_SCOPES.has(scope));
    if (invalid) {
      throw new Error(`Unsupported elevation scope: ${invalid}`);
    }
    return normalized;
  }

  sign(elevation) {
    const payload = Buffer.from(JSON.stringify(elevation)).toString("base64url");
    return `${TOKEN_VERSION}.${payload}.${this.hmac(`${TOKEN_VERSION}.${payload}`)}`;
  }

  hmac(value) {
    return crypto.createHmac("sha256", this.secret).update(value).digest("base64url");
  }
}
