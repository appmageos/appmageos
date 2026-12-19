import { createHmac, timingSafeEqual } from "node:crypto";

const SAFE_UID = /^[1-9][0-9]{0,9}$/;
// Installed app ids keep their case (org.example.Notes); built-in ids are lowercase.
const SAFE_APP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const APP_TRUST = new Set(["local", "store", "side-loaded"]);

function encode(value) {
  return Buffer.from(value).toString("base64url");
}

function signature(key, body) {
  return createHmac("sha256", key).update(body).digest();
}

export class CapabilityVerifier {
  constructor(key, { clock = () => Date.now() } = {}) {
    if (!key || key.length < 32) throw new TypeError("Session capability key must contain at least 32 bytes");
    this.key = key;
    this.clock = clock;
  }

  /**
   * A system token (no `aud`) or, with `aud: "app"`, an app-scoped token for one installed app:
   * it names the app and its trust and is only accepted on that app's own host (AppOrigins.js).
   */
  issue({ uid, user, userId, appId, sessionId, expiresAt, aud, trust }) {
    if (!SAFE_UID.test(String(uid)) || !SAFE_APP_ID.test(appId || "")) {
      throw new TypeError("Session capability requires a safe uid and appId");
    }
    if (aud !== undefined && (aud !== "app" || !APP_TRUST.has(trust))) {
      throw new TypeError("An app capability needs aud \"app\" and an external trust level");
    }
    const claims = { uid: String(uid), user, userId: userId || String(uid), appId, sessionId, exp: expiresAt };
    if (aud) Object.assign(claims, { aud, trust });
    const payload = encode(JSON.stringify(claims));
    return `${payload}.${signature(this.key, payload).toString("base64url")}`;
  }

  verify(token, { allowExpired = false } = {}) {
    if (typeof token !== "string") return null;
    const [payload, encodedSignature, extra] = token.split(".");
    if (!payload || !encodedSignature || extra) return null;
    let supplied;
    try {
      supplied = Buffer.from(encodedSignature, "base64url");
    } catch {
      return null;
    }
    const expected = signature(this.key, payload);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
    try {
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      if (!claims.exp || (!allowExpired && claims.exp <= this.clock()) || !SAFE_UID.test(String(claims.uid)) || !SAFE_APP_ID.test(claims.appId || "")) return null;
      if (claims.aud !== undefined && (claims.aud !== "app" || !APP_TRUST.has(claims.trust))) return null;
      return claims;
    } catch {
      return null;
    }
  }
}
