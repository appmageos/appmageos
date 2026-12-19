import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import crypto from "crypto";
import { execFile, spawn } from "child_process";
import net from "net";
import { loadOrCreatePersistentSecret } from "../helpers/persistent-secret.js";
import { noteElevationNeed } from "../helpers/elevation-needs.js";
import { liveAdminPasswordHint } from "../helpers/availability.js";

const TOKEN_VERSION = "elev1";
const DEFAULT_TTL_MS = 15 * 60 * 1000;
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
// Scopes that never open the session agent's administrator window: an approval for one of them is
// turned into a one-time grant for one action (armOneTimeGrant), which the session agent and Root1
// each spend once (disk-encryption-and-home-storage.md §5.8, §13).
const ONE_TIME_SCOPES = new Set(["disk.recovery-key"]);
const ONE_TIME_GRANT_MS = 60 * 1000;

const PAM_AUTH_HELPER = process.env.APPMAGE_PAM_AUTH_HELPER || "/usr/bin/appmage-pam-auth";
const POLKIT_ACTION_ID = "org.appmage.os.elevate";
const SESSION_AGENT_SOCKET = process.env.APPMAGE_SESSION_AGENT_SOCKET
  || `${process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`}/appmage/session-agent.sock`;

export default class OSElevationService extends BaseService {
  async initialize() {
    this.identity = await this.appServer.getService("OSIdentityService");
    this.activeElevations = new Map();
    // See OSSessionService's identical comment -- a random in-memory secret
    // here invalidates every already-granted elevation token on each
    // backend restart, same failure mode, same fix.
    this.secret = process.env.APPMAGE_OS_ELEVATION_SECRET
      || loadOrCreatePersistentSecret(this.identity.getDaemonUser().uid, "elevation-secret.key");
  }

  notifySessionAgent(request) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(SESSION_AGENT_SOCKET);
      let response = "";
      const timer = setTimeout(() => socket.destroy(new Error("session agent timed out")), 3000);
      socket.setEncoding("utf8");
      socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
      socket.on("data", chunk => { response += chunk; });
      socket.on("end", () => {
        clearTimeout(timer);
        try {
          const result = JSON.parse(response.trim());
          if (!result.ok) throw new Error(result.error || "session agent rejected elevation");
          resolve();
        } catch (error) { reject(error); }
      });
      socket.on("error", error => { clearTimeout(timer); reject(error); });
    });
  }

  async syncSessionAgentGrant(userId) {
    const expiresAt = Math.max(0, ...[...this.activeElevations.values()]
      .filter(item => item.subjectUserId === userId && item.expiresAt > Date.now())
      .filter(item => !item.scopes?.length || item.scopes.some(scope => !ONE_TIME_SCOPES.has(scope)))
      .map(item => item.expiresAt));
    await this.notifySessionAgent(expiresAt
      ? { kind: "grant", expires_at: expiresAt }
      : { kind: "revoke" });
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

  async requestElevation({ appId, windowId = null, scopes = [], reason = "", password = null }) {
    const user = this.identity.requireCurrentUser();
    const normalizedScopes = this.normalizeScopes(scopes);
    if (!this.canAttemptElevation(user)) {
      return {
        granted: false,
        requiresPassword: false,
        reason: "Current user is not an administrator."
      };
    }

    if (await this.hasPasswordlessSudo(user)) {
      const grant = this.grantElevation({ user, appId, windowId, scopes: normalizedScopes, reason, method: "polkit-nopasswd" });
      await this.syncSessionAgentGrant(user.userId);
      return grant;
    }

    if (!password) {
      // While trying AppMageOS the prompt says what the live account's password is.
      const livePassword = await liveAdminPasswordHint(user.username, this.availabilityContext || {}).catch(() => null);
      return {
        granted: false,
        requiresPassword: true,
        user: { username: user.username, userId: user.userId },
        scopes: normalizedScopes,
        reason: "Authentication required.",
        ...(livePassword ? { livePassword } : {})
      };
    }

    const authenticated = await this.validatePassword(user, password);
    if (!authenticated) {
      return {
        granted: false,
        requiresPassword: true,
        reason: "Authentication failed."
      };
    }

    const grant = this.grantElevation({ user, appId, windowId, scopes: normalizedScopes, reason, method: "polkit-password" });
    try {
      await this.syncSessionAgentGrant(user.userId);
    } catch (error) {
      this.activeElevations.delete(grant.elevation.elevationId);
      this.log.error("OSElevationService: session privilege agent unavailable:", error.message);
      return { granted: false, requiresPassword: false, reason: "The session privilege agent is unavailable." };
    }
    return grant;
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

  _verifyElevationToken(token, { appId = null, windowId = null, scopes = [] } = {}) {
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
    if (!active || active.expiresAt < Date.now()) {
      this.activeElevations.delete(elevation.elevationId);
      return null;
    }

    if (appId && active.appId !== appId) return null;
    if (windowId && active.windowId && active.windowId !== windowId) return null;
    const requiredScopes = this.normalizeScopes(scopes);
    if (!requiredScopes.every(scope => active.scopes.includes(scope))) return null;
    return active;
  }

  /** Spend an approval for a one-time SCOPE on one action: the token stops working here, and the
   * session agent (and through it Root1) gets one grant for SCOPE, used by the next matching
   * action only. False when TOKEN is not a live approval of SCOPE for APPID. */
  async armOneTimeGrant(token, { appId, scope }) {
    if (!ONE_TIME_SCOPES.has(scope)) return false;
    const elevation = this.checkElevationToken(token, { appId, scopes: [scope] });
    if (!elevation) return false;
    this.activeElevations.delete(elevation.elevationId);
    await this.notifySessionAgent({ kind: "one-time-grant", scope, expires_at: Date.now() + ONE_TIME_GRANT_MS });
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
    const elevation = this.verifyElevationToken(token);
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

  grantElevation({ user, appId, windowId, scopes, reason, method }) {
    const now = Date.now();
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
      issuedAt: now,
      expiresAt: now + Math.min(DEFAULT_TTL_MS, ...scopes.map((scope) => SCOPE_TTL_MS[scope] || DEFAULT_TTL_MS))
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

  // Verifies the given password against the user's account via the
  // "polkit-1" PAM service (see mkosi.extra/etc/pam.d/polkit-1), using the
  // appmage-pam-auth helper (subsystems/web-runtime/pam-auth-helper).
  //
  // This replaces a previous `sudo -S -p '' -v` password relay, which
  // authenticated against "sudo"'s PAM service (system-auth). That stack
  // lets a pam_systemd_home failure fall through to pam_unix, which can
  // never succeed for a systemd-homed account -- so a transient homed
  // unlock failure under I/O pressure got punished identically to a
  // genuine wrong password, and pam_faillock could hard-lock the account
  // even though the password was always correct. polkit-1's PAM stack is
  // designed specifically to avoid that trap; see its own comments for the
  // full explanation.
  validatePassword(user, password) {
    return new Promise((resolve) => {
      const child = spawn(PAM_AUTH_HELPER, [user.username], { stdio: ["pipe", "ignore", "ignore"] });
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      child.on("error", () => finish(false));
      child.on("exit", code => finish(code === 0));
      child.stdin.write(password);
      child.stdin.end();
      // A wrong password legitimately takes ~14-15s: PAM's own built-in
      // retry/fail-delay behavior on the polkit-1 stack, not something we
      // control or should shorten (it's deliberate anti-brute-force
      // slowdown). A correct password always resolves near-instantly.
      // This just needs to comfortably outlast that worst case rather than
      // race it.
      setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {}
        finish(false);
      }, 25000);
    });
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
