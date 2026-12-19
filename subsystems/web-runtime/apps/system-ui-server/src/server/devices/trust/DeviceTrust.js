// This machine's own list of trusted MageLink devices (design magelink-connector-app.md
// §5.3-5.4). The portal decides who may reach the machine; this list decides which device keys the
// machine itself accepts, so a compromised portal or relay can't add a device here silently:
//
//   1. The device brings a portal-signed ticket (device-proofs.js) naming itself, its key, this
//      machine, an OS user and capabilities, valid two minutes, usable once.
//   2. The machine hands out a fresh challenge (one use, 60 s); the device signs it with its key.
//   3. The device must be on this list with exactly that key. The first time, the person at this
//      machine is asked ("Allow <device> of <person> to connect?"), unless the policy auto-allows
//      devices of the AppMage login signed in here. After that a changed key for the same device id,
//      or a known key under a new device id, is refused.
//   4. A device revoked (signed notice from the portal, the signed list, or Settings here) is
//      refused for good, and its live sessions, channels and grants are closed at once.
//
// Approvals from a device are signed by its presence key, pinned here at first connection, and
// are checked against this list (verifyApproval), never against what the portal says.
//
// Storage: one JSON file per local user (the user whose session the device connects into),
// written atomically. Nothing here logs keys, tickets or signatures.
import { randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { readJsonSafe, writeJsonAtomic, withFileLock } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { TICKET_CAPABILITIES, deviceProofMessage, jwkThumbprint, openApproval, openPortalEnvelope, portalKeyFrom, publicJwk, verifyWithJwk } from "./device-proofs.js";

const CHALLENGE_TTL_MS = 60_000;
const CLOCK_SKEW_S = 30;
const APPROVAL_MAX_AGE_S = 300;
const PROMPT_COOLDOWN_MS = 60_000;
const NAME_MAX = 64;
export const POLICIES = ["ask", "my-logins"];

const refuse = (code, message) => Object.assign(new Error(message), { code });
const cleanName = (v, fallback) => String(v || "").replace(/[^\p{L}\p{N} ._'()@-]/gu, "").trim().slice(0, NAME_MAX) || fallback;
const sameText = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
const empty = () => ({ schemaVersion: 1, portalKey: null, policy: "ask", devices: {}, usedTickets: {}, usedApprovals: {}, revocationSeq: 0 });

/** What Settings shows (no keys). */
export function publicEntry(d) {
  return { deviceId: d.deviceId, name: d.name, ownerEmail: d.ownerEmail, platform: d.platform, keyStrength: d.keyStrength,
    state: d.state, decidedBy: d.decidedBy, addedAt: d.addedAt, lastSeenAt: d.lastSeenAt || null, revokedAt: d.revokedAt || null,
    revokedReason: d.revokedReason || null, hasPresenceKey: Boolean(d.presencePublicKey), live: 0 };
}

export class DeviceTrust {
  /**
   * @param {object} deps
   * @param {string} deps.file                         the trust list file
   * @param {() => Promise<{machineId:string|null, subscriptionId:string|null}>} deps.machine  this machine's account
   * @param {() => string} deps.localUser              the OS user of this session
   * @param {() => Promise<object>} deps.fetchTicketKey  GET <portal>/public/devices/ticket-key
   * @param {() => Promise<object|null>} [deps.fetchRevocations]  GET <portal>/public/devices/revocations (agent token)
   * @param {(req:{deviceName, ownerEmail, platform, keyStrength, capability}) => Promise<"allow"|"deny">} deps.ask  the on-screen question
   * @param {() => Promise<Array<{email:string, subscriptionId:string}>>} [deps.myLogins]  AppMage logins signed in here
   * @param {(deviceId:string) => Promise<void>} [deps.portalRevoke]  ask the portal to revoke (Settings here)
   * @param {(event:string, data:object) => void} [deps.emit]
   */
  constructor({ file, machine, localUser, fetchTicketKey, fetchRevocations = async () => null, ask, myLogins = async () => [], portalRevoke = async () => {}, emit = () => {}, log = null, now = () => Date.now() }) {
    Object.assign(this, { file, machine, localUser, fetchTicketKey, fetchRevocations, ask, myLogins, portalRevoke, emit, log, now });
    this.challenges = new Map(); // challengeId -> {challenge, expiresAt}
    this.live = new Map(); // deviceId -> Set<{kind, close}>
    this.asking = new Map(); // deviceId -> Promise (one question at a time per device)
    this.lastDenied = new Map(); // deviceId -> time
  }

  async read() { return { ...empty(), ...((await readJsonSafe(this.file, null)) || {}) }; }
  async write(state) {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    await writeJsonAtomic(this.file, state, { mode: 0o600 });
  }
  async update(fn) { return withFileLock(this.file, async () => { const s = await this.read(); const out = await fn(s); await this.write(s); return out; }); }

  /** The portal ticket key, pinned on first use and never replaced on its own (TOFU). */
  async portalKey() {
    const s = await this.read();
    if (s.portalKey?.key) return s.portalKey;
    const fetched = portalKeyFrom(await this.fetchTicketKey());
    return this.update((st) => {
      if (!st.portalKey?.key) st.portalKey = { ...fetched, pinnedAt: new Date(this.now()).toISOString() };
      return st.portalKey;
    });
  }

  // ── 1. challenge ──
  challenge() {
    const t = this.now();
    for (const [id, c] of this.challenges) if (c.expiresAt < t) this.challenges.delete(id);
    if (this.challenges.size > 256) throw refuse("DEVICE_BUSY", "Too many connections are starting. Try again in a minute.");
    const challengeId = randomBytes(12).toString("base64url");
    const challenge = randomBytes(32).toString("base64url");
    this.challenges.set(challengeId, { challenge, expiresAt: t + CHALLENGE_TTL_MS });
    return { challengeId, challenge, expiresAt: t + CHALLENGE_TTL_MS };
  }

  // ── 2. admit a device ──
  /**
   * Check a ticket and the device's signature over our challenge, then this machine's own list.
   * Returns {deviceId, name, ownerEmail, userId, localUser, capabilities, ticketId}. Throws with a
   * code on any refusal (TICKET_*, DEVICE_*).
   */
  async admit({ ticket, challengeId, signature, capability }) {
    // The challenge is used up first, whatever happens next (no retries on one challenge).
    const ch = this.challenges.get(String(challengeId || ""));
    this.challenges.delete(String(challengeId || ""));
    if (!ch || ch.expiresAt < this.now()) throw refuse("DEVICE_CHALLENGE_INVALID", "The connection challenge expired. Start again.");
    const pinned = await this.portalKey();
    const t = openPortalEnvelope(ticket, pinned, "appmage-device-ticket");
    const nowS = Math.floor(this.now() / 1000);
    if (!Number.isInteger(t.expiresAt) || !Number.isInteger(t.issuedAt) || t.expiresAt < nowS || t.issuedAt > nowS + CLOCK_SKEW_S || t.expiresAt - t.issuedAt > 600) throw refuse("TICKET_EXPIRED", "The ticket has expired.");
    const me = await this.machine();
    if (!me?.machineId || t.machineId !== me.machineId) throw refuse("TICKET_WRONG_MACHINE", "The ticket is for another machine.");
    if (me.subscriptionId && t.subscriptionId !== me.subscriptionId) throw refuse("TICKET_WRONG_MACHINE", "The ticket is from another account.");
    if (t.localUser !== null && t.localUser !== this.localUser()) throw refuse("TICKET_WRONG_USER", "The ticket is for another user on this machine.");
    if (!TICKET_CAPABILITIES.includes(capability) || !Array.isArray(t.capabilities) || !t.capabilities.includes(capability)) throw refuse("TICKET_CAPABILITY", "The ticket does not allow this.");
    if (!/^dev_[A-Za-z0-9_-]{22}$/u.test(String(t.deviceId || ""))) throw refuse("TICKET_INVALID", "The ticket names no device.");
    const jwk = publicJwk(t.devicePublicKey);
    if (!jwk || jwkThumbprint(jwk) !== t.deviceKeyJkt) throw refuse("TICKET_INVALID", "The ticket's device key is not valid.");
    // The device proves it holds that key, for this ticket, this machine and our fresh challenge.
    if (!verifyWithJwk(jwk, deviceProofMessage(t.ticketId, me.machineId, ch.challenge), signature)) throw refuse("DEVICE_PROOF_INVALID", "The device could not prove it holds its key.");
    // One use per ticket.
    const fresh = await this.update((s) => {
      for (const [id, exp] of Object.entries(s.usedTickets)) if (exp < nowS) delete s.usedTickets[id];
      if (s.usedTickets[t.ticketId]) return false;
      s.usedTickets[t.ticketId] = t.expiresAt;
      return true;
    });
    if (!fresh) throw refuse("TICKET_REUSED", "This ticket was already used.");
    await this.trust(t, jwk, capability);
    const entry = (await this.read()).devices[t.deviceId];
    return { deviceId: t.deviceId, name: entry.name, ownerEmail: entry.ownerEmail, userId: t.userId, localUser: t.localUser, capabilities: t.capabilities, ticketId: t.ticketId };
  }

  /** The machine's say: known key, refused change, or ask the person (or the policy) the first time. */
  async trust(t, jwk, capability) {
    const s = await this.read();
    const known = s.devices[t.deviceId];
    if (known?.state === "revoked") throw refuse("DEVICE_REVOKED", "This device was removed. It must be signed in again.");
    if (known && !sameText(known.keyJkt, t.deviceKeyJkt)) {
      this.log?.warn?.(`Device ${t.deviceId} came back with a different key; refused`);
      this.emit("device-key-changed", { deviceId: t.deviceId, name: known.name });
      throw refuse("DEVICE_KEY_CHANGED", "This device's key changed. Remove it in Settings and connect it again if this is expected.");
    }
    const twin = Object.values(s.devices).find((d) => d.deviceId !== t.deviceId && sameText(d.keyJkt, t.deviceKeyJkt));
    if (twin) throw refuse("DEVICE_KEY_CHANGED", "This key belongs to another device.");
    if (known?.state === "trusted") {
      await this.update((st) => { st.devices[t.deviceId].lastSeenAt = new Date(this.now()).toISOString(); });
      return known;
    }
    // First connection: the policy, else the person here.
    let decidedBy = null;
    if (s.policy === "my-logins") {
      const mine = (await this.myLogins().catch(() => [])).some((l) => l?.email && String(l.email).toLowerCase() === String(t.userEmail || "").toLowerCase() && String(l.subscriptionId || "") === String(t.subscriptionId));
      if (mine) decidedBy = "policy";
    }
    if (!decidedBy) {
      const last = this.lastDenied.get(t.deviceId);
      if (last && this.now() - last < PROMPT_COOLDOWN_MS) throw refuse("DEVICE_NOT_ALLOWED", "The person at this computer did not allow this device. Try again later.");
      if (!this.asking.has(t.deviceId)) {
        const q = Promise.resolve(this.ask({ deviceName: cleanName(t.deviceName, "A device"), ownerEmail: String(t.userEmail || ""), platform: t.platform, keyStrength: t.keyStrength, capability }))
          .catch(() => "deny").finally(() => this.asking.delete(t.deviceId));
        this.asking.set(t.deviceId, q);
      }
      const answer = await this.asking.get(t.deviceId) ?? "deny";
      if (answer !== "allow") {
        this.lastDenied.set(t.deviceId, this.now());
        throw refuse("DEVICE_NOT_ALLOWED", "The person at this computer did not allow this device.");
      }
      decidedBy = "person";
    }
    const presence = publicJwk(t.presencePublicKey);
    const entry = await this.update((st) => {
      const again = st.devices[t.deviceId];
      if (again?.state === "revoked") throw refuse("DEVICE_REVOKED", "This device was removed.");
      if (again?.state === "trusted") return again;
      st.devices[t.deviceId] = {
        deviceId: t.deviceId, name: cleanName(t.deviceName, "Device"), ownerEmail: String(t.userEmail || "").slice(0, 200), userId: String(t.userId || ""),
        subscriptionId: String(t.subscriptionId || ""), platform: String(t.platform || ""), keyStrength: String(t.keyStrength || ""),
        publicKey: jwk, keyJkt: t.deviceKeyJkt, presencePublicKey: presence, presenceKeyJkt: presence ? jwkThumbprint(presence) : null,
        state: "trusted", decidedBy, addedAt: new Date(this.now()).toISOString(), lastSeenAt: new Date(this.now()).toISOString(), revokedAt: null, revokedReason: null,
      };
      return st.devices[t.deviceId];
    });
    this.emit("device-trusted", { deviceId: entry.deviceId, name: entry.name, decidedBy });
    return entry;
  }

  // ── 3. live sessions ──
  /** A session, channel or grant opened for a device: closed at once when the device is revoked. */
  attach(deviceId, handle) {
    if (!handle || typeof handle.close !== "function") throw new TypeError("attach needs {kind, close()}");
    if (!this.live.has(deviceId)) this.live.set(deviceId, new Set());
    this.live.get(deviceId).add(handle);
    return () => { this.live.get(deviceId)?.delete(handle); };
  }

  async dropLive(deviceId, reason) {
    const handles = [...(this.live.get(deviceId) || [])];
    this.live.delete(deviceId);
    await Promise.all(handles.map(async (h) => { try { await h.close(reason); } catch (err) { this.log?.warn?.(`Closing ${h.kind || "session"} of a revoked device failed: ${err.message}`); } }));
    return handles.length;
  }

  // ── 4. revocation ──
  async markRevoked(deviceId, { reason, at, keyJkt = null }) {
    await this.update((s) => {
      const d = s.devices[deviceId];
      if (d) Object.assign(d, { state: "revoked", revokedAt: d.revokedAt || at, revokedReason: d.revokedReason || reason });
      // Not seen here yet: remember the refusal anyway, so it can never be allowed later.
      else s.devices[deviceId] = { deviceId, name: "Removed device", state: "revoked", keyJkt, revokedAt: at, revokedReason: reason, addedAt: at, decidedBy: "portal" };
    });
    const closed = await this.dropLive(deviceId, "device-revoked");
    this.emit("device-revoked", { deviceId, reason, closed });
    return closed;
  }

  /**
   * The portal's `device-revoked` command (AgentConnectionService relays it here).
   * @param {{notice: object}} payload  the signed notice envelope
   */
  async handleRevocation(payload) {
    const pinned = await this.portalKey();
    const n = openPortalEnvelope(payload?.notice, pinned, "appmage-device-revocation");
    const me = await this.machine();
    if (me?.subscriptionId && n.subscriptionId !== me.subscriptionId) throw refuse("TICKET_WRONG_MACHINE", "The notice is for another account.");
    if (!/^dev_[A-Za-z0-9_-]{22}$/u.test(String(n.deviceId || ""))) throw refuse("TICKET_INVALID", "The notice names no device.");
    const closed = await this.markRevoked(n.deviceId, { reason: String(n.reason || "revoked").slice(0, 64), at: new Date(Number(n.revokedAt) * 1000).toISOString(), keyJkt: n.deviceKeyJkt || null });
    await this.update((s) => { s.revocationSeq = Math.max(Number(s.revocationSeq || 0), Number(n.seq || 0)); });
    return { ok: true, deviceId: n.deviceId, closed };
  }

  /** On (re)connect: apply the portal's signed list (missed notices while offline). */
  async syncRevocations() {
    const doc = await this.fetchRevocations();
    if (!doc) return { ok: false, applied: 0 };
    const list = openPortalEnvelope(doc, await this.portalKey(), "appmage-device-revocations");
    const me = await this.machine();
    if (!me?.machineId || list.machineId !== me.machineId || (me.subscriptionId && list.subscriptionId !== me.subscriptionId)) throw refuse("TICKET_WRONG_MACHINE", "The list is for another machine.");
    const s = await this.read();
    // An older list never undoes anything (it can only add revocations anyway).
    if (Number(list.seq || 0) < Number(s.revocationSeq || 0)) return { ok: true, applied: 0, stale: true };
    let applied = 0;
    for (const e of Array.isArray(list.entries) ? list.entries.slice(0, 10_000) : []) {
      if (!/^dev_[A-Za-z0-9_-]{22}$/u.test(String(e?.deviceId || ""))) continue;
      if (s.devices[e.deviceId]?.state === "revoked") continue;
      await this.markRevoked(e.deviceId, { reason: String(e.reason || "revoked").slice(0, 64), at: new Date(Number(e.revokedAt) * 1000).toISOString(), keyJkt: e.deviceKeyJkt || null });
      applied += 1;
    }
    await this.update((st) => { st.revocationSeq = Math.max(Number(st.revocationSeq || 0), Number(list.seq || 0)); });
    return { ok: true, applied };
  }

  // ── approvals signed by the device's presence key ──
  /**
   * Check a signed approval against this machine's pinned presence key.
   * @param {object} envelope  {v, kind: "appmage-device-approval", payload, signature}
   * @param {{deviceId, requestId, requestDigest}} expected  what this machine asked
   * Returns {decision: "allow"|"deny", approvalId}.
   */
  async verifyApproval(envelope, { deviceId, requestId, requestDigest }) {
    const s = await this.read();
    const d = s.devices[deviceId];
    if (!d || d.state !== "trusted") throw refuse("DEVICE_NOT_TRUSTED", "This device is not trusted on this computer.");
    const body = openApproval(envelope, d.presencePublicKey);
    const me = await this.machine();
    const nowS = Math.floor(this.now() / 1000);
    if (body.deviceId !== deviceId || body.machineId !== me?.machineId) throw refuse("APPROVAL_INVALID", "The approval is for another device or machine.");
    if (!sameText(body.requestId, requestId) || !sameText(body.requestDigest, requestDigest)) throw refuse("APPROVAL_INVALID", "The approval is for another request.");
    if (!Number.isInteger(body.at) || body.at < nowS - APPROVAL_MAX_AGE_S || body.at > nowS + CLOCK_SKEW_S) throw refuse("APPROVAL_EXPIRED", "The approval is too old.");
    if (!["allow", "deny"].includes(body.decision) || typeof body.approvalId !== "string" || body.approvalId.length < 16 || body.approvalId.length > 128) throw refuse("APPROVAL_INVALID", "The approval is malformed.");
    const fresh = await this.update((st) => {
      for (const [id, exp] of Object.entries(st.usedApprovals || {})) if (exp < nowS) delete st.usedApprovals[id];
      st.usedApprovals ||= {};
      if (st.usedApprovals[body.approvalId]) return false;
      st.usedApprovals[body.approvalId] = nowS + APPROVAL_MAX_AGE_S + CLOCK_SKEW_S;
      return true;
    });
    if (!fresh) throw refuse("APPROVAL_REUSED", "This approval was already used.");
    return { decision: body.decision, approvalId: body.approvalId };
  }

  // ── Settings › Connected devices ──
  async list() {
    const s = await this.read();
    return { policy: s.policy, devices: Object.values(s.devices).map((d) => ({ ...publicEntry(d), live: this.live.get(d.deviceId)?.size || 0 })) };
  }

  async rename(deviceId, name) {
    return this.update((s) => {
      const d = s.devices[deviceId];
      if (!d) throw refuse("DEVICE_UNKNOWN", "No such device on this computer.");
      d.name = cleanName(name, d.name);
      return { ok: true, name: d.name };
    });
  }

  /** Remove a device from here: refused at once on this machine, and revoked at the portal. */
  async revoke(deviceId) {
    const s = await this.read();
    if (!s.devices[deviceId]) throw refuse("DEVICE_UNKNOWN", "No such device on this computer.");
    const closed = await this.markRevoked(deviceId, { reason: "removed-on-machine", at: new Date(this.now()).toISOString() });
    let portal = "revoked";
    try { await this.portalRevoke(deviceId); } catch (err) { portal = "not-reached"; this.log?.warn?.(`Portal revoke for ${deviceId} failed: ${err.message}`); }
    return { ok: true, closed, portal };
  }

  async setPolicy(policy) {
    if (!POLICIES.includes(policy)) throw refuse("DEVICE_POLICY_INVALID", `policy must be ${POLICIES.join(" or ")}`);
    await this.update((s) => { s.policy = policy; });
    return { ok: true, policy };
  }
}
