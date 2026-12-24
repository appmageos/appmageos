import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { forbidden, runtimeUnavailable, unauthorized } from "./GatewayErrors.js";
import { dirname, join } from "node:path";
import { OWN_FILES, OWN_FILES_HEADER } from "../shared/own-files.js";
import { APP_TOKEN_COOKIE, appHostLabel } from "./AppOrigins.js";

// resolve() runs on every request and WebSocket upgrade, so it does no
// subprocess work: a token is checked in memory plus one capability-file read,
// and the greeter uid is read from /etc/passwd once and cached.

const SAFE_UID = /^[1-9][0-9]{0,9}$/;
const SAFE_APP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function bearer(request) {
  const authorization = request.headers.get("authorization") || "";
  if (authorization.startsWith("Bearer ")) return authorization.slice(7);
  const cookie = request.headers.get("cookie") || "";
  for (const item of cookie.split(";")) {
    const [name, ...value] = item.trim().split("=");
    if (name === "appmage_session") return decodeURIComponent(value.join("="));
  }
  return null;
}

/** Every value of the app-token cookie (another app on the same site may have tossed one in). */
export function appTokens(request) {
  const values = [];
  for (const item of (request.headers.get("cookie") || "").split(";")) {
    const [name, ...value] = item.trim().split("=");
    if (name === APP_TOKEN_COOKIE) {
      try { values.push(decodeURIComponent(value.join("="))); } catch {}
    }
  }
  return values;
}

export class SessionRouter {
  constructor({ authenticate, socketRoot = "/run/appmage/sessions", socketName = "runtime.sock", capabilityRoot, passwdPath = "/etc/passwd" } = {}) {
    if (typeof authenticate !== "function") throw new TypeError("SessionRouter requires authenticate(token)");
    this.authenticate = authenticate;
    this.socketRoot = socketRoot;
    this.socketName = socketName;
    this.capabilityRoot = capabilityRoot || join(dirname(socketRoot), "session-capabilities");
    this.passwdPath = passwdPath;
  }

  async activateCapability({ uid, sessionId }) {
    if (!SAFE_UID.test(String(uid)) || typeof sessionId !== "string" || !sessionId) {
      throw new TypeError("Active session capability requires a safe uid and sessionId");
    }
    await mkdir(this.capabilityRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(this.capabilityRoot, `${uid}.session`), `${sessionId}\n`, { mode: 0o600 });
  }

  async capabilityIsActive(identity) {
    if (!identity?.sessionId || !SAFE_UID.test(String(identity.uid))) return false;
    try {
      const activeSessionId = (await readFile(join(this.capabilityRoot, `${identity.uid}.session`), "utf8")).trim();
      if (!activeSessionId || activeSessionId !== identity.sessionId) return false;
      return true;
    } catch {
      return false;
    }
  }

  async runtimeIsListening(uid) {
    try {
      return (await stat(`${this.socketRoot}/${uid}/${this.socketName}`)).isSocket();
    } catch {
      return false;
    }
  }

  async refreshCapability(request, expiresAt, scope = { kind: "system" }) {
    if (!this.verifier) throw unauthorized("Session verifier is unavailable");
    const identity = scope.kind === "app"
      ? this.appClaims(request, scope.label, { allowExpired: true })
      : this.verifier.verify(bearer(request), { allowExpired: true });
    // An app token renews only on its own app's host, never as a system session.
    if (!identity || (scope.kind !== "app" && identity.aud !== undefined) || !(await this.capabilityIsActive(identity))) {
      throw unauthorized("Session cannot be renewed");
    }
    // The login is live but its runtime socket is not there: the session
    // runtime is restarting. That is temporary, not a revoked session, so the
    // page must keep its socket and wait rather than give up.
    if (!(await this.runtimeIsListening(identity.uid))) throw runtimeUnavailable();
    return {
      identity,
      token: this.verifier.issue({ ...identity, expiresAt }),
    };
  }

  /** The active capability's session id for a uid, or null. */
  async activeSessionId(uid) {
    if (!SAFE_UID.test(String(uid))) return null;
    try {
      return (await readFile(join(this.capabilityRoot, `${uid}.session`), "utf8")).trim() || null;
    } catch {
      return null;
    }
  }

  /**
   * Identity for a request. A request is authenticated by a valid, live session token. Without one it
   * is the login screen's only when the kernel says the greeter account opened the connection
   * (`peerUid`, asked for only then); it goes to that account's own runtime, where only what is
   * declared for the login screen is open (shared/audience.js). Nothing the request says about itself
   * (its path, `Referer`, `originPath`) makes it anyone's, and there is no fallback to "the first
   * logged-in user" (audit U1).
   */
  async resolve(request, scope = { kind: "system" }, peerUid = null) {
    let identity;
    if (scope.kind === "app") {
      // An app host accepts only its own app-scoped cookie: never a system token, a bearer
      // header, or another app's token (audit F1).
      identity = this.appClaims(request, scope.label);
      if (!identity) throw unauthorized("App session required");
    } else {
      const token = bearer(request);
      identity = token ? (await this.authenticate(token, request)) || this.expiredButLive(token) : null;
      if (!identity) {
        const greeter = await this.greeterIdentity(peerUid);
        if (greeter) return greeter;
        throw unauthorized(token ? "Invalid session" : "Session token required");
      }
      // An app token is valid only on its app's own origin.
      if (identity?.aud !== undefined) throw unauthorized("App session is not valid here");
    }
    if (!identity?.uid || !SAFE_UID.test(String(identity.uid)) || !SAFE_APP_ID.test(identity.appId || "")) {
      throw unauthorized("Invalid session");
    }
    if (identity.sessionId && !(await this.capabilityIsActive(identity))) throw unauthorized("Invalid session");
    const uid = String(identity.uid);
    const socket = `${this.socketRoot}/${uid}/${this.socketName}`;
    try {
      const metadata = await stat(socket);
      if (!metadata.isSocket()) throw forbidden("Invalid session endpoint");
    } catch (error) {
      // EACCES: a session server that is starting has its folder, but has not let the gateway in yet
      // (session/AccessControl.js).
      if (error?.code !== "ENOENT" && error?.code !== "EACCES") throw error;
    }
    return {
      ...identity,
      uid,
      userId: identity.userId || uid,
      socket,
      transportSocket: `${this.socketRoot}/${uid}/transport.sock`,
    };
  }

  /** Verified claims of the app cookie bound to this host's app, or null. */
  appClaims(request, label, { allowExpired = false } = {}) {
    if (!this.verifier) return null;
    for (const token of appTokens(request)) {
      const claims = this.verifier.verify(token, { allowExpired });
      if (claims?.aud === "app" && appHostLabel(claims.appId) === label) return claims;
    }
    return null;
  }

  /** A new app-scoped token for an installed app, minted for a system caller (GatewayServer). */
  issueAppToken(identity, app, expiresAt) {
    if (!this.verifier) throw unauthorized("Session verifier is unavailable");
    return this.verifier.issue({ uid: identity.uid, user: identity.user, userId: identity.userId, sessionId: identity.sessionId,
      appId: app.id, aud: "app", trust: app.trust, expiresAt });
  }

  /**
   * A token past its expiry whose login is still the active one. The shell
   * injects the token it was started with into every page it loads, so a page
   * opened hours into a session starts with an expired token and its first
   * requests (icons, before the transport's own refresh lands) carry it.
   * Anyone holding such a token can already renew it at /api/session/refresh,
   * so accepting it here grants nothing new; the login generation, not the
   * expiry, is what revokes a token. Tokens without a login generation are
   * never accepted expired. The capability check follows in resolve().
   */
  expiredButLive(token) {
    const identity = this.verifier?.verify(token, { allowExpired: true });
    return identity?.sessionId ? identity : null;
  }

  /** The greeter account's uid (read once), or null. */
  async greeterAccount() {
    if (this.greeterUid === undefined) {
      try {
        const passwd = await readFile(this.passwdPath, "utf8");
        const line = passwd.split("\n").find(entry => entry.startsWith("greeter:"));
        const uid = line ? Number(line.split(":")[2]) : NaN;
        this.greeterUid = Number.isInteger(uid) && uid > 0 ? uid : null;
      } catch {
        this.greeterUid = null;
      }
    }
    return this.greeterUid;
  }

  /** The login screen's identity, when the greeter account itself opened this connection; else null. */
  async greeterIdentity(peerUid) {
    if (typeof peerUid !== "function") return null;
    const uid = await this.greeterAccount();
    if (uid === null || (await peerUid().catch(() => null)) !== uid) return null;
    return {
      uid: String(uid),
      userId: `unix:${uid}`,
      user: "greeter",
      appId: "os-core",
      socket: `${this.socketRoot}/${uid}/${this.socketName}`,
      transportSocket: `${this.socketRoot}/${uid}/transport.sock`,
    };
  }
}

export function forwardHeaders(request, identity) {
  const headers = new Headers(request.headers);
  for (const name of ["connection", "host", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]) {
    headers.delete(name);
  }
  headers.delete("x-appmage-uid");
  headers.delete("x-appmage-user");
  headers.delete("x-appmage-user-id");
  headers.delete("x-appmage-app-id");
  headers.delete("x-appmage-trust");
  headers.delete(OWN_FILES_HEADER);
  if (identity[OWN_FILES]) headers.set(OWN_FILES_HEADER, "1");
  headers.delete("authorization");
  const applicationCookies = (headers.get("cookie") || "")
    .split(";")
    .map(value => value.trim())
    .filter(value => value && !value.startsWith("appmage_session=") && !value.startsWith(`${APP_TOKEN_COOKIE}=`));
  if (applicationCookies.length) headers.set("cookie", applicationCookies.join("; "));
  else headers.delete("cookie");
  headers.set("x-appmage-uid", identity.uid);
  if (identity.user) headers.set("x-appmage-user", identity.user);
  headers.set("x-appmage-user-id", identity.userId || identity.uid);
  headers.set("x-appmage-app-id", identity.appId);
  // Only an app-scoped token carries a trust level; its absence means a system caller.
  if (identity.trust) headers.set("x-appmage-trust", identity.trust);
  return headers;
}
