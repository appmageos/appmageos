// Who may open a device channel, and whose approvals count (on top of the device trust list).
//
// MachineChannel asks one "gate" for this, with four calls:
//   gate.challenge()                                   -> {challengeId, challenge}
//   gate.admit({hello, challengeId, proof, capability, machineId, localUser, onWaiting?})
//                                                      -> {deviceId, presenceKey (JWK, or null: cannot approve), ticketVerified}
//   gate.attach(deviceId, {kind, close(reason)})       -> detach()   (revocation closes live channels)
//   gate.verifyApproval(envelope, {deviceId, requestId, requestDigest}) -> {decision, approvalId}
//
// TrustServiceGate is the real one: W5's DeviceTrustService (devices/trust/), which checks the
// portal-signed ticket against the pinned portal key, the device's proof over our challenge
// (`"appmage-device-proof:v1\n" + ticketId + "\n" + machineId + "\n" + challenge`), this machine's
// trusted-device list (consent on first use, refused key changes, revocations) and presence-key
// approvals.
//
// DevTicketGate exists only for development: the portal's unsigned web stand-in ticket
// (`stub: true`, DeviceChannelRpc) lets the test page reach the Assistant before a browser can do
// the DPoP device sign-in. It is refused unless the bridge is started with dev tickets allowed
// (APPMAGE_DEVICE_CHANNEL_DEV_TICKETS=1), and the channel then reports ticketVerified: false.
//
// The machine key (the device pins it; it signs the channel transcript) is FileMachineKey for now:
// one P-256 key per user in the session owner's state directory (0600).
import path from "node:path";
import { createHash, createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { readJsonSafe, writeJsonAtomic, withFileLock, savedOrInPlace, sinceStart } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { protectedStore } from "../../helpers/user-data-paths.js";
import { channelError, generateSigningKey, publicKeyOf, signWith } from "./DeviceChannelCrypto.js";
import { deviceProofMessage, openApproval, publicJwk, verifyWithJwk } from "../../devices/trust/device-proofs.js";

export const ASSISTANT_CAPABILITY = "assistant";
const DEV_CHALLENGE_TTL_MS = 60_000;
const APPROVAL_MAX_AGE_S = 300;

function stateDir() {
  return protectedStore("app-state", ["device-channel"]);
}

/** What a device signs for an approval request: binds the answer to what it showed. */
export function requestDigest(request) {
  return createHash("sha256").update(JSON.stringify([String(request?.id || ""), String(request?.threadId || ""), String(request?.toolName || ""), String(request?.description || "")])).digest("hex");
}

/** A wire key {alg, spki} or a JWK, as a public JWK (null if neither). */
export function toJwk(key) {
  if (!key) return null;
  if (typeof key.spki === "string") {
    try { return publicJwk(publicKeyOf(key).export({ format: "jwk" })); } catch { return null; }
  }
  return publicJwk(key);
}

/** Whether two keys ({alg, spki} or JWK) are the same public key. */
export function sameKey(a, b) {
  const ja = toJwk(a), jb = toJwk(b);
  return Boolean(ja && jb && ja.kty === jb.kty && ja.crv === jb.crv && ja.x === jb.x && (ja.y || "") === (jb.y || ""));
}

const ticketBody = (ticket) => {
  if (typeof ticket?.payload === "string") { try { return JSON.parse(ticket.payload); } catch { return null; } }
  return ticket && typeof ticket === "object" ? ticket : null;
};

// ---- the real gate --------------------------------------------------------------------------------

export class TrustServiceGate {
  /** @param {() => Promise<object>} getService resolves DeviceTrustService */
  constructor(getService) { this.getService = getService; }

  async challenge() { return (await this.getService()).challenge(); }

  async admit({ hello, challengeId, proof, capability, localUser, onWaiting }) {
    const svc = await this.getService();
    if (ticketBody(hello.ticket)?.stub) throw channelError("TICKET_INVALID", "This machine does not accept development tickets.");
    const body = ticketBody(hello.ticket);
    // The keys in the encrypted handshake must be the keys the portal signed for this device.
    if (!sameKey(body?.devicePublicKey, hello.deviceKey)) throw channelError("TICKET_INVALID", "The ticket names another device key.");
    // A ticket with no presence key is a browser's (MageLink web build): it may chat, never approve.
    // The presence key in its hello is the page's own and is never trusted.
    const presence = body?.presencePublicKey ?? null;
    if (presence !== null && !sameKey(presence, hello.presenceKey)) throw channelError("TICKET_INVALID", "The ticket names another presence key.");
    const who = await svc.admit({ ticket: hello.ticket, challengeId, signature: proof, capability, onWaiting });
    if (who.localUser !== localUser) throw channelError("TICKET_WRONG_USER", "The ticket is for another user on this machine.");
    if (who.deviceId !== hello.deviceId) throw channelError("TICKET_INVALID", "The ticket is for another device.");
    return { deviceId: who.deviceId, name: who.name, presenceKey: presence === null ? null : publicJwk(presence), ticketVerified: true };
  }

  async attach(deviceId, handle) { return (await this.getService()).attach(deviceId, handle); }

  async allows(deviceId, use) { return (await this.getService()).allows(deviceId, use); }

  async verifyApproval(envelope, expected) { return (await this.getService()).verifyApproval(envelope, expected); }
}

// ---- development gate -----------------------------------------------------------------------------

export class DevTicketGate {
  constructor({ file = path.join(stateDir(), "dev-trusted-devices.json"), now = null, since = now || sinceStart } = {}) {
    this.file = file;
    this.now = now || Date.now;
    this.since = since; // how long a challenge lasts
    this.challenges = new Map();
    this.used = new Map();
    this.live = new Map();
  }

  challenge() {
    const t = this.since();
    for (const [id, c] of this.challenges) if (c.endsAt < t) this.challenges.delete(id);
    const challengeId = randomBytes(12).toString("base64url");
    const challenge = randomBytes(32).toString("base64url");
    this.challenges.set(challengeId, { challenge, endsAt: t + DEV_CHALLENGE_TTL_MS });
    return { challengeId, challenge };
  }

  async admit({ hello, challengeId, proof, capability, machineId, localUser }) {
    const ch = this.challenges.get(String(challengeId || ""));
    this.challenges.delete(String(challengeId || ""));
    if (!ch || ch.endsAt < this.since()) throw channelError("DEVICE_CHALLENGE_INVALID", "The connection challenge expired. Start again.");
    const t = ticketBody(hello.ticket);
    if (!t?.stub) throw channelError("TICKET_INVALID", "Not a development ticket.");
    if (t.machineId !== machineId) throw channelError("TICKET_WRONG_MACHINE", "The ticket is for another machine.");
    if (t.localUser !== localUser) throw channelError("TICKET_WRONG_USER", "The ticket is for another user on this machine.");
    if (t.deviceId !== hello.deviceId) throw channelError("TICKET_INVALID", "The ticket is for another device.");
    if (!Array.isArray(t.capabilities) || !t.capabilities.includes(capability)) throw channelError("TICKET_CAPABILITY", "The ticket does not allow this.");
    let exp = Number(t.expiresAt);
    if (exp > 0 && exp < 1e12) exp *= 1000;
    if (!Number.isFinite(exp) || exp <= this.now()) throw channelError("TICKET_EXPIRED", "The ticket has expired.");
    if (!sameKey(t.devicePublicKey, hello.deviceKey) || !sameKey(t.presencePublicKey, hello.presenceKey)) throw channelError("TICKET_INVALID", "The ticket names other keys.");
    if (!verifyWithJwk(toJwk(hello.deviceKey), deviceProofMessage(t.ticketId, machineId, ch.challenge), proof)) throw channelError("DEVICE_PROOF_INVALID", "The device could not prove it holds its key.");
    await this._tofu(hello);
    return { deviceId: hello.deviceId, name: "Development device", presenceKey: toJwk(hello.presenceKey), ticketVerified: false };
  }

  /** Pins a device id to its keys on first use; a changed key is refused after. */
  async _tofu({ deviceId, deviceKey, presenceKey }) {
    await withFileLock(this.file, async () => {
      const store = (await readJsonSafe(this.file, null)) || { devices: {} };
      const known = store.devices[deviceId];
      if (known && (!sameKey(known.deviceKey, deviceKey) || !sameKey(known.presenceKey, presenceKey))) {
        throw channelError("DEVICE_KEY_CHANGED", "This device's key changed; remove it on the machine and connect again.");
      }
      store.devices[deviceId] = { deviceKey, presenceKey, pinnedAt: known?.pinnedAt || this.now(), lastSeenAt: this.now() };
      await savedOrInPlace(writeJsonAtomic(this.file, store, { mode: 0o600 }));
    });
  }

  attach(deviceId, handle) {
    if (!this.live.has(deviceId)) this.live.set(deviceId, new Set());
    this.live.get(deviceId).add(handle);
    return () => this.live.get(deviceId)?.delete(handle);
  }

  async verifyApproval(envelope, { deviceId, requestId, requestDigest: digest, presenceKey, machineId }) {
    const body = openApproval(envelope, presenceKey);
    const nowS = Math.floor(this.now() / 1000);
    if (body.deviceId !== deviceId || body.machineId !== machineId) throw channelError("APPROVAL_INVALID", "The approval is for another device or machine.");
    if (body.requestId !== requestId || body.requestDigest !== digest) throw channelError("APPROVAL_INVALID", "The approval is for another request.");
    if (!Number.isInteger(body.at) || body.at < nowS - APPROVAL_MAX_AGE_S || body.at > nowS + 30) throw channelError("APPROVAL_EXPIRED", "The approval is too old.");
    if (!["allow", "deny"].includes(body.decision) || typeof body.approvalId !== "string" || body.approvalId.length < 16) throw channelError("APPROVAL_INVALID", "The approval is malformed.");
    if (this.used.has(body.approvalId)) throw channelError("APPROVAL_REUSED", "This approval was already used.");
    this.used.set(body.approvalId, nowS);
    return { decision: body.decision, approvalId: body.approvalId };
  }
}

// ---- the machine key ------------------------------------------------------------------------------

export class FileMachineKey {
  constructor({ file = protectedStore("app-state", ["device-channel", "machine-key.json"]) } = {}) {
    this.file = file;
    this.loaded = null;
  }

  async _load() {
    this.loaded ||= withFileLock(this.file, async () => {
      const stored = await readJsonSafe(this.file, null);
      if (stored?.pkcs8 && stored.alg === "ES256") {
        const privateKey = createPrivateKey({ key: Buffer.from(stored.pkcs8, "base64"), format: "der", type: "pkcs8" });
        return { alg: "ES256", privateKey, wire: { alg: "ES256", spki: stored.spki } };
      }
      const key = generateSigningKey("ES256");
      await savedOrInPlace(writeJsonAtomic(this.file, { alg: "ES256", spki: key.wire.spki, pkcs8: key.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"), createdAt: Date.now() }, { mode: 0o600 }));
      return { alg: "ES256", privateKey: key.privateKey, wire: key.wire };
    }).catch((error) => { this.loaded = null; throw error; }); // a failed attempt is forgotten: the next call tries again
    return this.loaded;
  }

  async publicKey() { return (await this._load()).wire; }

  async sign(message) {
    const key = await this._load();
    return signWith(key.alg, key.privateKey, message);
  }
}

/** For tests and in-memory use. */
export class MemoryMachineKey {
  constructor(alg = "ES256") { this.key = generateSigningKey(alg); }
  async publicKey() { return this.key.wire; }
  async sign(message) { return signWith(this.key.alg, this.key.privateKey, message); }
}

export { createPublicKey };
