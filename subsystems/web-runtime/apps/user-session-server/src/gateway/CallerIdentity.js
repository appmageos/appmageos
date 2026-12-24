import { readFile } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";

/**
 * Who is calling the gateway, decided by the kernel rather than by anything
 * the request says about itself (audit U1/U2).
 *
 * The gateway listens on loopback TCP, so there is no SO_PEERCRED. The kernel
 * still records the owning UID of every socket in /proc/net/tcp{,6}: the
 * caller's end of the connection is the row whose local port is the caller's
 * port and whose remote port is the gateway's. That UID is the identity of
 * the process that opened the connection, which nothing in the request can
 * forge. Only used for the rare token-minting call, so the file read is not
 * on a hot path.
 */
export async function loopbackPeerUid(remote, gatewayPort, { procRoot = "/proc" } = {}) {
  const peerPort = Number(remote?.port);
  if (!Number.isInteger(peerPort) || peerPort <= 0 || !Number.isInteger(Number(gatewayPort))) return null;
  if (remote?.address && !isLoopback(remote.address)) return null;
  const localHex = peerPort.toString(16).toUpperCase().padStart(4, "0");
  const remoteHex = Number(gatewayPort).toString(16).toUpperCase().padStart(4, "0");
  for (const table of ["net/tcp", "net/tcp6"]) {
    let text;
    try {
      text = await readFile(`${procRoot}/${table}`, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 8) continue;
      const [, local, rem, state, , , , uid] = fields;
      // 01 = ESTABLISHED. The gateway's own accepted socket has the ports the
      // other way round (local 7070), so it can never match here.
      if (state !== "01") continue;
      if (local.split(":")[1] === localHex && rem.split(":")[1] === remoteHex) {
        const value = Number(uid);
        return Number.isInteger(value) && value >= 0 ? value : null;
      }
    }
  }
  return null;
}

function isLoopback(address) {
  const value = String(address).replace(/^::ffff:/, "");
  return value === "::1" || /^127\./.test(value);
}

/**
 * The shared greeter secret, which user-session-runtime-key.service generates each boot. The gateway
 * gets it as a systemd credential. Missing or empty file
 * means greeter minting is refused (fail closed); there is no development
 * fallback.
 */
export class GreeterSecret {
  constructor({ path = process.env.APPMAGE_GREETER_TOKEN_SECRET_FILE || "/run/appmage-greeter-token/secret" } = {}) {
    this.path = path;
  }

  async matches(candidate) {
    if (typeof candidate !== "string" || !candidate) return false;
    let expected;
    try {
      expected = (await readFile(this.path, "utf8")).trim();
    } catch {
      return false;
    }
    if (expected.length < 32) return false;
    return same(expected, candidate);
  }
}

const same = (expected, candidate) => {
  const a = Buffer.from(expected);
  const b = Buffer.from(String(candidate).trim());
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * One secret per account and boot, which shows that a caller is the person's session and not only
 * a program with the same uid. It is a file that only the account and the gateway can read, so every
 * program of the session can read it, while an installed app's sandbox has no such file in it.
 * Root makes it before the account's user manager starts (scripts/ensure-session-secret.sh).
 */
export class SessionSecrets {
  constructor({ root = "/run/appmage/session-secrets" } = {}) {
    this.root = root;
  }

  file(uid) {
    if (!Number.isSafeInteger(uid) || uid < 0) throw new TypeError("A session secret requires a uid");
    return join(this.root, String(uid));
  }

  async matches(uid, candidate) {
    if (typeof candidate !== "string" || !candidate) return false;
    const expected = await readFile(this.file(uid), "utf8").then(text => text.trim()).catch(() => "");
    return expected.length >= 32 && same(expected, candidate);
  }
}

/**
 * Browser-origin policy for state-changing requests and WebSocket upgrades.
 * First-party surfaces all load from the gateway's own loopback origin. A
 * request with any other Origin (a website, a sandboxed frame's "null") is
 * refused even if it carries a cookie. Native clients send no Origin and are
 * judged by their token alone.
 */
export function originAllowed(request, port) {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  return trustedOrigins(port).has(origin);
}

const originCache = new Map();
function trustedOrigins(port) {
  let set = originCache.get(port);
  if (!set) {
    set = new Set([`http://localhost:${port}`, `http://127.0.0.1:${port}`, `http://[::1]:${port}`]);
    originCache.set(port, set);
  }
  return set;
}

export const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
