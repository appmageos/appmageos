// This machine's own list of trusted MageLink devices (design magelink-connector-app.md
// §5.3-5.4). The portal decides who may reach the machine; this list decides which device keys the
// machine itself accepts, so a compromised portal or relay can't add a device here silently:
//
//   1. The device brings a portal-signed ticket (device-proofs.js) naming itself, its key, this
//      machine, an OS user and capabilities, valid two minutes, usable once.
//   2. The machine hands out a fresh challenge (one use, 60 s); the device signs it with its key.
//   3. The device must be on this list with exactly that key. The first time, the person at this
//      machine is asked once, for everything ("Pair this device?", a switch for each use), unless the
//      policy auto-allows devices of the AppMage login signed in here. After that a changed key for the
//      same device id, or a known key under a new device id, is refused.
//   4. A device revoked (signed notice from the portal, the signed list, or Settings here) is
//      refused for good, and its live sessions, channels and grants are closed at once.
//
// Approvals from a device are signed by its presence key, pinned here at first connection, and
// are checked against this list (verifyApproval), never against what the portal says.
//
// What a paired device may do here (DEVICE_USES: allow | ask | off) is kept in its entry
// (specs/device-permissions.md). A use its entry doesn't name was added later: it is asked about.
// A device allowed without "Remember" is kept in memory only, until it has disconnected.
//
// A remote desktop comes without a proof of the device itself: the portal's signed ticket says which
// device asks for it (admitDesktop). One without a valid ticket is not recognised, and follows its own
// setting (`unrecognised`): it can't be paired or remembered.
//
// Storage: one JSON file per local user (the user whose session the device connects into),
// written atomically. Nothing here logs keys, tickets or signatures.
import { randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { QUESTION_MS } from "../../desktop/PersonQuestion.js";
import { readJsonSafe, writeJsonAtomic, withFileLock, sinceStart } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { TICKET_CAPABILITIES, deviceProofMessage, jwkThumbprint, openApproval, openPortalEnvelope, portalKeyFrom, publicJwk, verifyWithJwk } from "./device-proofs.js";

const CHALLENGE_TTL_MS = 60_000;
const CLOCK_SKEW_S = 30;
const APPROVAL_MAX_AGE_S = 300;
const PROMPT_COOLDOWN_MS = 60_000;
const NAME_MAX = 64;
/** How long a device that isn't remembered may be away before it counts as disconnected. */
const AWAY_MS = 120_000;
/** A ticket held for a desktop whose person has not signed in yet is checked for the time it came. */
const HELD_TICKET_MS = 12 * 3600_000;
/** A desktop that is just starting can't show a question yet: it is tried again for this long after the sign-in. */
const DESKTOP_START_MS = 30_000;
export const POLICIES = ["ask", "my-logins"];
export const DEVICE_USES = ["desktop", "assistant"];
export const USE_SETTINGS = ["allow", "ask", "off"];
/** A device allowed before there were settings keeps what it could do without a question. */
const BEFORE_SETTINGS = { desktop: "allow", assistant: "allow" };
/** Stands for the viewers that aren't recognised, where a device id is asked for. */
export const UNRECOGNISED = "unrecognised";
const USE_OF = { assistant: "assistant", "remote-desktop": "desktop" };
const OFF = {
  assistant: ["DEVICE_ASSISTANT_OFF", "The Assistant is off for this device on this computer."],
  desktop: ["DEVICE_DESKTOP_OFF", "Remote desktop is off for this device on this computer."],
};
export const NO_REQUEST_TEXT = "This computer got no request to allow this device. Try again. If it stays, the AppMage service needs an update.";
export const SCREEN_LOCKED_TEXT = "This computer is locked. Unlock it, then try again.";

const refuse = (code, message) => Object.assign(new Error(message), { code });
const cleanName = (v, fallback) => String(v || "").replace(/[^\p{L}\p{N} ._'()@-]/gu, "").trim().slice(0, NAME_MAX) || fallback;
const sameText = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
/** What a paired device may do here now. */
export function permissionsOf(device) {
  const set = device.permissions || BEFORE_SETTINGS;
  return Object.fromEntries(DEVICE_USES.map((use) => [use, USE_SETTINGS.includes(set[use]) ? set[use] : "ask"]));
}
/** Has a person chosen this one (also "ask"), or was the use added after the device was paired? */
const isChosen = (device, use) => USE_SETTINGS.includes((device.permissions || BEFORE_SETTINGS)[use]);
const everyUse = (setting) => Object.fromEntries(DEVICE_USES.map((use) => [use, setting]));

const empty = () => ({ schemaVersion: 1, portalKey: null, policy: "ask", unrecognised: null, devices: {}, usedTickets: {}, usedApprovals: {}, revocationSeq: 0 });

/** What Settings shows (no keys). */
export function publicEntry(d) {
  return { deviceId: d.deviceId, name: d.name, ownerEmail: d.ownerEmail, platform: d.platform, keyStrength: d.keyStrength,
    state: d.state, decidedBy: d.decidedBy, addedAt: d.addedAt, lastSeenAt: d.lastSeenAt || null, revokedAt: d.revokedAt || null,
    revokedReason: d.revokedReason || null, hasPresenceKey: Boolean(d.presencePublicKey), remembered: d.temporary !== true, live: 0 };
}

export class DeviceTrust {
  /**
   * @param {object} deps
   * @param {string} deps.file                         the trust list file
   * @param {() => Promise<{machineId:string|null, subscriptionId:string|null}>} deps.machine  this machine's account
   * @param {() => string} deps.localUser              the OS user of this session
   * @param {() => Promise<object>} deps.fetchTicketKey  GET <portal>/public/devices/ticket-key
   * @param {() => Promise<object|null>} [deps.fetchRevocations]  GET <portal>/public/devices/revocations (agent token)
   * @param {(req:{kind, deviceName, ownerEmail, platform, keyStrength, uses?, use?, remember?}, options:{signal}) => Promise<"allow"|"deny"|{answer:"allow", uses?, remember?}>} deps.ask
   *   the on-screen question (kind "pair", "use" or "unrecognised"); throws when it could not be shown
   * @param {() => Promise<string|null>} [deps.unrecognisedDefault]  the administrator's setting for viewers that aren't recognised
   * @param {() => Promise<Array<{email:string, subscriptionId:string, userId:string|null}>>} [deps.myLogins]  AppMage logins signed in here; `userId` is the portal user this login was recorded for
   * @param {(deviceId:string) => Promise<void>} [deps.portalRevoke]  ask the portal to revoke (Settings here)
   * @param {(event:string, data:object) => void} [deps.emit]
   * @param {(text:string) => Promise<string>} [deps.say]  a text for the person, in the language of this computer
   */
  constructor({ file, machine, localUser, fetchTicketKey, fetchRevocations = async () => null, ask, myLogins = async () => [], portalRevoke = async () => {}, unrecognisedDefault = async () => null, emit = () => {}, say = async (text) => text, log = null, now = null, since = now || sinceStart, askAgainMs = 1000 }) {
    Object.assign(this, { file, machine, localUser, fetchTicketKey, fetchRevocations, ask, myLogins, portalRevoke, unrecognisedDefault, emit, say, log, now: now || Date.now, since, askAgainMs });
    this.challenges = new Map(); // challengeId -> {challenge, endsAt}
    this.live = new Map(); // deviceId -> Set<{kind, close}>
    this.asking = new Map(); // key -> {answer: Promise, since, waiting, controller} (one question at a time per device)
    this.lastDenied = new Map(); // key -> since()
    this.temporary = new Map(); // deviceId -> the entry of a device allowed without "Remember"
  }

  entry(state, deviceId) { return Object.hasOwn(state.devices, String(deviceId)) ? state.devices[deviceId] : this.temporary.get(String(deviceId)) || null; }
  entries(state) { return [...Object.values(state.devices), ...[...this.temporary.values()].filter((d) => !Object.hasOwn(state.devices, d.deviceId))]; }

  /** Change one paired device, wherever it is kept. */
  async change(deviceId, fn) {
    return this.update((s) => {
      const d = this.entry(s, deviceId);
      if (d?.state !== "trusted") throw refuse("DEVICE_UNKNOWN", "No such device on this computer.");
      return fn(d);
    });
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
    const t = this.since();
    for (const [id, c] of this.challenges) if (c.endsAt < t) this.challenges.delete(id);
    if (this.challenges.size > 256) throw refuse("DEVICE_BUSY", "Too many connections are starting. Try again in a minute.");
    const challengeId = randomBytes(12).toString("base64url");
    const challenge = randomBytes(32).toString("base64url");
    this.challenges.set(challengeId, { challenge, endsAt: t + CHALLENGE_TTL_MS });
    return { challengeId, challenge, expiresAt: this.now() + CHALLENGE_TTL_MS };
  }

  // ── 2. admit a device ──
  /**
   * Check a ticket and the device's signature over our challenge, then this machine's own list.
   * Returns {deviceId, name, ownerEmail, userId, localUser, capabilities, ticketId}. Throws with a
   * code on any refusal (TICKET_*, DEVICE_*). `onWaiting({timeoutMs})` is called when the answer
   * now depends on the person here, before they are asked.
   */
  async admit({ ticket, challengeId, signature, capability, onWaiting = null }) {
    // The challenge is used up first, whatever happens next (no retries on one challenge).
    const ch = this.challenges.get(String(challengeId || ""));
    this.challenges.delete(String(challengeId || ""));
    if (!ch || ch.endsAt < this.since()) throw refuse("DEVICE_CHALLENGE_INVALID", "The connection challenge expired. Start again.");
    if (!USE_OF[capability]) throw refuse("TICKET_CAPABILITY", "This computer has no setting for this use."); // nothing gets past the settings
    const { t, jwk, me } = await this.openTicket(ticket, capability);
    // The device proves it holds that key, for this ticket, this machine and our fresh challenge.
    if (!verifyWithJwk(jwk, deviceProofMessage(t.ticketId, me.machineId, ch.challenge), signature)) throw refuse("DEVICE_PROOF_INVALID", "The device could not prove it holds its key.");
    await this.useTicket(t);
    const entry = await this.trust(t, jwk, USE_OF[capability], { onWaiting });
    return { deviceId: t.deviceId, name: entry.name, ownerEmail: entry.ownerEmail, userId: t.userId, localUser: t.localUser, capabilities: t.capabilities, ticketId: t.ticketId };
  }

  /** The portal's signature, and that the ticket is for this machine, this user and this capability, now (or at `at`). */
  async openTicket(ticket, capability, at = this.now()) {
    const t = openPortalEnvelope(ticket, await this.portalKey(), "appmage-device-ticket");
    const nowS = Math.floor(at / 1000);
    if (!Number.isInteger(t.expiresAt) || !Number.isInteger(t.issuedAt) || t.expiresAt < nowS || t.issuedAt > nowS + CLOCK_SKEW_S || t.expiresAt - t.issuedAt > 600) throw refuse("TICKET_EXPIRED", "The ticket has expired.");
    const me = await this.machine();
    if (!me?.machineId || t.machineId !== me.machineId) throw refuse("TICKET_WRONG_MACHINE", "The ticket is for another machine.");
    if (me.subscriptionId && t.subscriptionId !== me.subscriptionId) throw refuse("TICKET_WRONG_MACHINE", "The ticket is from another account.");
    if (t.localUser !== null && t.localUser !== this.localUser()) throw refuse("TICKET_WRONG_USER", "The ticket is for another user on this machine.");
    if (!TICKET_CAPABILITIES.includes(capability) || !Array.isArray(t.capabilities) || !t.capabilities.includes(capability)) throw refuse("TICKET_CAPABILITY", "The ticket does not allow this.");
    if (!/^dev_[A-Za-z0-9_-]{22}$/u.test(String(t.deviceId || ""))) throw refuse("TICKET_INVALID", "The ticket names no device.");
    const jwk = publicJwk(t.devicePublicKey);
    if (!jwk || jwkThumbprint(jwk) !== t.deviceKeyJkt) throw refuse("TICKET_INVALID", "The ticket's device key is not valid.");
    return { t, jwk, me };
  }

  /** One use per ticket. */
  async useTicket(t) {
    const nowS = Math.floor(this.now() / 1000);
    const fresh = await this.update((s) => {
      for (const [id, exp] of Object.entries(s.usedTickets)) if (exp < nowS) delete s.usedTickets[id];
      if (s.usedTickets[t.ticketId]) return false;
      s.usedTickets[t.ticketId] = Math.max(t.expiresAt, nowS + HELD_TICKET_MS / 1000);
      return true;
    });
    if (!fresh) throw refuse("TICKET_REUSED", "This ticket was already used.");
  }

  /** The list's say about a ticket's device: its entry, null for a new one; throws for a removed or changed one. */
  known(s, t) {
    const known = this.entry(s, t.deviceId);
    if (known?.state === "revoked") throw refuse("DEVICE_REVOKED", "This device was removed. It must be signed in again.");
    if (known && !sameText(known.keyJkt, t.deviceKeyJkt)) {
      this.log?.warn?.(`Device ${t.deviceId} came back with a different key; refused`);
      this.emit("device-key-changed", { deviceId: t.deviceId, name: known.name });
      throw refuse("DEVICE_KEY_CHANGED", "This device's key changed. Remove it in Settings and connect it again if this is expected.");
    }
    const twin = this.entries(s).find((d) => d.deviceId !== t.deviceId && sameText(d.keyJkt, t.deviceKeyJkt));
    if (twin) throw refuse("DEVICE_KEY_CHANGED", "This key belongs to another device.");
    return known;
  }

  /**
   * The machine's say about one use: a paired device by its setting, a new one by the policy or the person.
   * `again`: it already has this very thing (a line that dropped), so "ask" doesn't ask a second time.
   */
  async trust(t, jwk, use, { onWaiting = null, signal = null, again = false, machine = null } = {}) {
    const s = await this.read();
    let entry = this.known(s, t);
    if (entry) await this.change(t.deviceId, (d) => { d.lastSeenAt = new Date(this.now()).toISOString(); });
    else entry = await this.pair(s, t, jwk, { onWaiting, signal });
    if (!use) return entry;
    const setting = permissionsOf(entry)[use];
    if (setting === "off") throw refuse(...OFF[use]);
    if (setting === "allow" || again) return entry;
    await this.question(`${t.deviceId}|${use}${machine ? `|${machine}` : ""}`, { onWaiting, signal }, async (options) => {
      const said = await this.ask({ kind: "use", use, ...(machine ? { machine } : {}), deviceName: entry.name, remember: !isChosen(entry, use) }, options);
      if (said?.answer === "allow" && said.remember === true) await this.setPermission(t.deviceId, use, "allow");
      return said?.answer || said;
    });
    // The setting can have changed while the person was asked.
    const now = this.entry(await this.read(), t.deviceId);
    if (now?.state !== "trusted") throw refuse("DEVICE_REVOKED", "This device was removed.");
    if (permissionsOf(now)[use] === "off") throw refuse(...OFF[use]);
    return now;
  }

  /** The first connection: the policy, else the person here, asked once for everything. */
  async pair(s, t, jwk, { onWaiting, signal }) {
    if (s.policy === "my-logins") {
      const mine = (await this.myLogins().catch(() => [])).some((l) => l?.email && l.userId && String(l.userId) === String(t.userId || "") && String(l.email).toLowerCase() === String(t.userEmail || "").toLowerCase() && String(l.subscriptionId || "") === String(t.subscriptionId));
      if (mine) return this.add(t, jwk, { decidedBy: "policy", permissions: everyUse("allow") });
    }
    await this.question(t.deviceId, { onWaiting, signal }, async (options) => {
      const said = await this.ask({ kind: "pair", uses: DEVICE_USES, deviceName: cleanName(t.deviceName, "A device"), ownerEmail: String(t.userEmail || ""), platform: t.platform, keyStrength: t.keyStrength }, options);
      const answer = said?.answer || said;
      if (answer !== "allow") return answer;
      const permissions = Object.fromEntries(DEVICE_USES.map((use) => [use, said.uses && said.uses[use] !== true ? "off" : "allow"]));
      await this.add(t, jwk, { decidedBy: "person", permissions, temporary: said.remember === false });
      return "allow";
    });
    const entry = this.entry(await this.read(), t.deviceId);
    if (entry?.state !== "trusted") throw refuse("DEVICE_REVOKED", "This device was removed.");
    return entry;
  }

  async add(t, jwk, { decidedBy, permissions, temporary = false }) {
    const presence = publicJwk(t.presencePublicKey);
    const at = new Date(this.now()).toISOString();
    const made = {
      deviceId: t.deviceId, name: cleanName(t.deviceName, "Device"), ownerEmail: String(t.userEmail || "").slice(0, 200), userId: String(t.userId || ""),
      subscriptionId: String(t.subscriptionId || ""), platform: String(t.platform || ""), keyStrength: String(t.keyStrength || ""),
      publicKey: jwk, keyJkt: t.deviceKeyJkt, presencePublicKey: presence, presenceKeyJkt: presence ? jwkThumbprint(presence) : null,
      state: "trusted", decidedBy, permissions, addedAt: at, lastSeenAt: at, revokedAt: null, revokedReason: null,
    };
    const entry = await this.update((st) => {
      const again = this.entry(st, t.deviceId);
      if (again?.state === "revoked") throw refuse("DEVICE_REVOKED", "This device was removed.");
      if (again?.state === "trusted") return again;
      if (temporary) this.temporary.set(t.deviceId, Object.assign(made, { temporary: true }));
      else st.devices[t.deviceId] = made;
      return made;
    });
    this.leaveLater(t.deviceId);
    this.emit("device-trusted", { deviceId: entry.deviceId, name: entry.name, decidedBy });
    return entry;
  }

  /**
   * One question at a time for `key`; whoever needs the same answer meanwhile waits for it too. When nobody waits
   * for it any more (`signal`), it leaves the screen. Resolves only for Allow. `alone`: an answer is never shared,
   * because nobody can tell these viewers apart.
   */
  async question(key, { onWaiting, signal, alone = false }, ask) {
    const last = this.lastDenied.get(key);
    if (last && this.since() - last < PROMPT_COOLDOWN_MS) throw refuse("DEVICE_NOT_ALLOWED", "The person at this computer did not allow this device. Try again later.");
    let open = this.asking.get(key);
    // One that was taken back is just leaving the screen; its end is nobody's answer.
    while (open?.controller.signal.aborted) { await open.answer; open = this.asking.get(key); }
    if (open && alone) throw refuse("DEVICE_QUESTION_NOT_SHOWN", "This computer is already asking about another remote desktop. Try again in a minute.");
    const passed = open ? this.since() - open.since : 0;
    if (!open) {
      const controller = new AbortController();
      open = { since: this.since(), waiting: 0, controller };
      open.answer = (async () => ask({ signal: controller.signal }))()
        .catch((error) => {
          if (/^DEVICE_/u.test(error?.code || "")) return error;
          this.log?.warn?.(`The question about ${key} could not be shown: ${error?.message}`);
          return error?.reason === "SESSION_LOCKED" ? "locked" : "not-shown";
        })
        .then((answer) => {
          this.asking.delete(key);
          if (answer === "deny" && !controller.signal.aborted) this.lastDenied.set(key, this.since());
          return answer;
        });
      this.asking.set(key, open);
    }
    onWaiting?.({ timeoutMs: Math.max(1000, QUESTION_MS - passed) });
    open.waiting += 1;
    let leave;
    const left = new Promise((resolve) => { leave = () => resolve("left"); });
    if (signal?.aborted) leave(); else signal?.addEventListener("abort", leave, { once: true });
    const answer = await Promise.race([open.answer, left]);
    signal?.removeEventListener("abort", leave);
    open.waiting -= 1;
    if (answer === "left" && !open.waiting) open.controller.abort();
    if (answer instanceof Error) throw answer;
    if (answer === "allow") return;
    // Nobody refused, so nothing is held against the device: it may ask again at once.
    if (answer === "left") throw refuse("DEVICE_LEFT", "Nobody waits for the answer any more.");
    if (answer === "locked") throw refuse("DEVICE_SCREEN_LOCKED", await this.say(SCREEN_LOCKED_TEXT));
    if (answer === "not-shown") throw refuse("DEVICE_QUESTION_NOT_SHOWN", "This computer could not show its question about this device, so nobody answered it. Unlock the computer and try again.");
    throw refuse("DEVICE_NOT_ALLOWED", "The person at this computer did not allow this device.");
  }

  // ── a remote desktop ──
  /**
   * May this remote desktop open, or go on? The machine agent asks (DeviceDesktopGate), with the ticket the portal
   * sent. Resolves with {deviceId}, null for a viewer that isn't recognised; throws DEVICE_*.
   * @param {string|null} [request.ticket]
   * @param {number|null} [request.at]        when the ticket came, for a desktop at which somebody signed in only now
   * @param {boolean} [request.starting]      somebody just signed in: the question is tried again while the new desktop can't show it
   * @param {string|null} [request.signedInBy]  the device at which the password of this private desktop was typed
   * @param {boolean} [request.unasked]       it opens without a question before: only the setting for viewers that aren't recognised can allow it
   * @param {string|null} [request.machine]   the virtual machine this is about; else it is the desktop itself
   * @param {() => void} [request.onWaiting]  a question goes to the screen now; its time starts
   * @param {string|null} [request.openFor]   the device that has this session open already
   */
  async admitDesktop({ ticket = null, at = null, starting = false, signedInBy = null, openFor = null, unasked = false, machine = null, signal = null, onWaiting = null }) {
    if (unasked) return this.admitUnrecognised({ signal, unasked });
    const signInUntil = starting ? this.since() + DESKTOP_START_MS : 0;
    let opened = null;
    if (ticket) {
      const came = Number.isFinite(at) && at <= this.now() && at >= this.now() - HELD_TICKET_MS ? at : this.now();
      try {
        opened = await this.openTicket(ticket, "remote-desktop", came);
        await this.useTicket(opened.t);
      } catch (error) {
        this.log?.warn?.(`The ticket of a remote desktop is not valid (${error?.code || error?.message}); its viewer is not recognised`);
        opened = null;
      }
    }
    // The ticket counts once, so only the question is repeated. Every answer, also none in time, is final.
    for (;;) {
      try {
        return await this.admitViewer(opened, { signedInBy, openFor, machine, signal, onWaiting });
      } catch (error) {
        if (error?.code !== "DEVICE_QUESTION_NOT_SHOWN" || this.since() >= signInUntil) throw error;
        await new Promise((resolve) => { setTimeout(resolve, this.askAgainMs).unref?.(); });
        if (signal?.aborted) throw error;
      }
    }
  }

  /** `opened`: the viewer's ticket {t, jwk}, null for one that isn't recognised. */
  async admitViewer(opened, { signedInBy, openFor, machine, signal, onWaiting }) {
    if (!opened) return this.admitUnrecognised({ signal, machine, onWaiting });
    const { t, jwk } = opened;
    const known = this.known(await this.read(), t);
    if (known && permissionsOf(known).desktop === "off") throw refuse(...OFF.desktop);
    if (signedInBy !== t.deviceId) await this.trust(t, jwk, "desktop", { signal, onWaiting, again: openFor === t.deviceId, machine });
    return { deviceId: t.deviceId };
  }

  async unrecognisedSetting(state = null) {
    const { unrecognised } = state || await this.read();
    if (USE_SETTINGS.includes(unrecognised)) return unrecognised;
    const byAdministrator = await this.unrecognisedDefault().catch(() => null);
    return USE_SETTINGS.includes(byAdministrator) ? byAdministrator : "ask";
  }

  async admitUnrecognised({ signal, unasked = false, machine = null, onWaiting = null }) {
    const setting = await this.unrecognisedSetting();
    if (setting === "off") throw refuse("DEVICE_DESKTOP_OFF", "Remote desktop is off on this computer for devices it doesn't recognise.");
    if (setting === "allow") return { deviceId: null };
    if (unasked) throw refuse("DEVICE_NOT_ALLOWED", await this.say(NO_REQUEST_TEXT));
    await this.question(UNRECOGNISED, { signal, onWaiting, alone: true }, async (options) => {
      const said = await this.ask({ kind: "unrecognised", ...(machine ? { machine } : {}) }, options);
      return said?.answer || said;
    });
    if (await this.unrecognisedSetting() === "off") throw refuse("DEVICE_DESKTOP_OFF", "Remote desktop is off on this computer for devices it doesn't recognise.");
    return { deviceId: null };
  }

  /** Whether a device that was admitted may still do this. */
  async allows(deviceId, use) {
    const d = this.entry(await this.read(), deviceId);
    return d?.state === "trusted" && permissionsOf(d)[use] !== "off";
  }

  /** May a remote desktop that is open stay open? A device that signed in to a private desktop need not be paired. */
  async desktopMayStay({ deviceId, signedIn = false }) {
    const s = await this.read();
    if (!deviceId) return signedIn || await this.unrecognisedSetting(s) !== "off";
    const d = this.entry(s, deviceId);
    if (!d) return signedIn;
    return d.state === "trusted" && permissionsOf(d).desktop !== "off";
  }

  /**
   * May what comes with this open remote desktop (the phone's camera) start without a question of its own? Only when
   * every viewer that has it is a paired device whose Screen and control is on Allow.
   */
  async desktopIsAllowed(sessionId) {
    const viewers = [...this.live].filter(([, handles]) => [...handles].some((h) => h.kind === "desktop" && h.id === sessionId)).map(([deviceId]) => deviceId);
    const permissions = await Promise.all(viewers.map((deviceId) => this.permissionsFor(deviceId)));
    return viewers.length > 0 && permissions.every((p) => p?.desktop === "allow");
  }

  // ── 3. live sessions ──
  /**
   * A session, channel or grant opened for a device: closed at once when the device is revoked, or when its `kind`
   * (one of DEVICE_USES) is turned off.
   */
  attach(deviceId, handle) {
    if (!handle || typeof handle.close !== "function") throw new TypeError("attach needs {kind, close()}"); // a remote desktop also has its `id`
    if (!this.live.has(deviceId)) this.live.set(deviceId, new Set());
    this.live.get(deviceId).add(handle);
    return () => { this.live.get(deviceId)?.delete(handle); this.leaveLater(deviceId); };
  }

  /** A device that isn't remembered is forgotten once nothing of it has been open for a while. */
  leaveLater(deviceId) {
    const d = this.temporary.get(deviceId);
    if (!d || this.live.get(deviceId)?.size) return;
    clearTimeout(d.timer);
    Object.defineProperty(d, "timer", { configurable: true, value: setTimeout(() => {
      if (this.temporary.get(deviceId) !== d || this.live.get(deviceId)?.size) return;
      this.temporary.delete(deviceId);
      this.emit("device-left", { deviceId });
    }, this.awayMs ?? AWAY_MS) });
    d.timer.unref?.();
  }

  async dropLive(deviceId, reason, kind = null) {
    const handles = [...(this.live.get(deviceId) || [])].filter((h) => !kind || h.kind === kind);
    for (const h of handles) this.live.get(deviceId).delete(h);
    await Promise.all(handles.map(async (h) => { try { await h.close(reason); } catch (err) { this.log?.warn?.(`Closing ${h.kind || "session"} of a revoked device failed: ${err.message}`); } }));
    return handles.length;
  }

  // ── 4. revocation ──
  async markRevoked(deviceId, { reason, at, keyJkt = null }) {
    await this.update((s) => {
      const temporary = this.temporary.get(deviceId);
      if (temporary) { s.devices[deviceId] ||= { ...temporary }; delete s.devices[deviceId].temporary; }
      const d = s.devices[deviceId];
      if (d) Object.assign(d, { state: "revoked", revokedAt: d.revokedAt || at, revokedReason: d.revokedReason || reason });
      // Not seen here yet: remember the refusal anyway, so it can never be allowed later.
      else s.devices[deviceId] = { deviceId, name: "Removed device", state: "revoked", keyJkt, revokedAt: at, revokedReason: reason, addedAt: at, decidedBy: "portal" };
    });
    this.temporary.delete(deviceId);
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
    const d = this.entry(s, deviceId);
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

  // ── Settings › Paired devices ──
  async list() {
    const s = await this.read();
    return { policy: s.policy, unrecognised: await this.unrecognisedSetting(s),
      devices: this.entries(s).map((d) => ({ ...publicEntry(d), live: this.live.get(d.deviceId)?.size || 0, ...(d.state === "trusted" ? { permissions: permissionsOf(d) } : {}) })) };
  }

  /** What this device may do here now, or null for one that is not paired (any more). */
  async permissionsFor(deviceId) {
    const d = this.entry(await this.read(), deviceId);
    return d?.state === "trusted" ? permissionsOf(d) : null;
  }

  /** The person's choice for one device. Returns when it is carried out: Off has ended what was running. */
  async setPermission(deviceId, use, setting) {
    if (!DEVICE_USES.includes(use) || !USE_SETTINGS.includes(setting)) throw refuse("DEVICE_PERMISSION_INVALID", `Choose ${USE_SETTINGS.join(", ")} for ${DEVICE_USES.join(", ")}.`);
    await this.change(deviceId, (d) => { d.permissions = { ...(d.permissions || BEFORE_SETTINGS), [use]: setting }; });
    if (setting === "off") await this.dropLive(deviceId, `${use}-off`, use);
    this.emit("device-permissions", { deviceId, use, setting });
    return { ok: true, permissions: await this.permissionsFor(deviceId) };
  }

  /** What happens with a remote desktop whose viewer brings no device that this computer can recognise. */
  async setUnrecognised(setting) {
    if (!USE_SETTINGS.includes(setting)) throw refuse("DEVICE_PERMISSION_INVALID", `Choose ${USE_SETTINGS.join(", ")}.`);
    await this.update((s) => { s.unrecognised = setting; });
    if (setting === "off") await this.dropLive(UNRECOGNISED, "desktop-off");
    this.emit("unrecognised-setting", { deviceId: null, setting });
    return { ok: true, unrecognised: setting };
  }

  async rename(deviceId, name) {
    return this.update((s) => {
      const d = this.entry(s, deviceId);
      if (!d) throw refuse("DEVICE_UNKNOWN", "No such device on this computer.");
      d.name = cleanName(name, d.name);
      return { ok: true, name: d.name };
    });
  }

  /** Remove a device from here: refused at once on this machine, and revoked at the portal. */
  async revoke(deviceId) {
    const s = await this.read();
    if (!this.entry(s, deviceId)) throw refuse("DEVICE_UNKNOWN", "No such device on this computer.");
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
