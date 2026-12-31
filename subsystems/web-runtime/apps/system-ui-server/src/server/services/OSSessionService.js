import { BaseService, serverSecret } from "../../../../user-session-server/src/runtime-kit/index.js";
import crypto from "crypto";
import { loadOrCreatePersistentSecret } from "../helpers/persistent-secret.js";

const TOKEN_VERSION = "os1";
const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;

export default class OSSessionService extends BaseService {
  async initialize() {
    this.identity = await this.appServer.getService("OSIdentityService");
    // A random in-memory secret used to invalidate every already-issued
    // session token on each backend restart -- including the token held by
    // the long-lived native shell, which doesn't itself restart alongside
    // the backend. That broke the shell's ability to reconnect after any
    // backend restart (its cached token could no longer be validated),
    // which looked like every app failing to launch until a full relogin
    // minted a fresh token through a brand new shell process. Persisted
    // per-user instead, so it survives backend restarts.
    this.secret = serverSecret("APPMAGE_OS_SESSION_SECRET")
      || loadOrCreatePersistentSecret(this.identity.getDaemonUser().uid, "session-secret.key");
  }

  createSessionForUser(user, options = {}) {
    const normalized = this.identity.normalizeUser(user);
    const now = Date.now();
    const session = {
      version: TOKEN_VERSION,
      userId: normalized.userId,
      username: normalized.username,
      uid: normalized.uid,
      gid: normalized.gid,
      home: normalized.home,
      runtimeDir: normalized.runtimeDir,
      roles: options.roles || normalized.roles,
      sessionType: options.sessionType || "desktop",
      issuedAt: now,
      expiresAt: now + (options.ttlMs || DEFAULT_TTL_MS)
    };

    return {
      token: this.sign(session),
      session
    };
  }

  createGreeterSession() {
    const now = Date.now();
    const session = {
      version: TOKEN_VERSION,
      userId: "greeter",
      username: "greeter",
      uid: null,
      gid: null,
      home: "/var/lib/greetd",
      runtimeDir: null,
      roles: ["os:greeter"],
      sessionType: "greeter",
      issuedAt: now,
      expiresAt: now + DEFAULT_TTL_MS
    };
    return { token: this.sign(session), session };
  }

  verifyToken(token) {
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

    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!session.expiresAt || session.expiresAt < Date.now()) return null; // time of day: the token is valid across a restart of the server and the computer
    if (session.username && session.uid !== null && session.uid !== undefined) {
      const current = this.identity.resolveUserByName(session.username);
      if (current.uid !== session.uid || current.home !== session.home) return null;
    }
    return session;
  }

  sign(session) {
    const payload = Buffer.from(JSON.stringify(session)).toString("base64url");
    return `${TOKEN_VERSION}.${payload}.${this.hmac(`${TOKEN_VERSION}.${payload}`)}`;
  }

  hmac(value) {
    return crypto.createHmac("sha256", this.secret).update(value).digest("base64url");
  }
}
