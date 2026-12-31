// The `device` channel of the notification router (MageLink design §6.2): approvals,
// questions, results and messages reach the person's phone or browser through the OSPortal push
// gateway, as hints only.
//
// What leaves this computer for an item: { kind, id, state, localUser, urgency } and, per device
// that registered a hint key, a preview sealed to that key (only that device can open it). Never
// the text in the clear: the portal and the push services (Google, Apple, a UnifiedPush server)
// see ids. The phone wakes, pulls the portal inbox, then fetches the content from this computer
// over the end-to-end device channel. When the item is answered anywhere, the router
// withdraws it and the hint `state: "closed"` removes the notification from the phone.
//
// Sealed preview (format v1, ECIES on P-256):
//   eph = new P-256 key; shared = ECDH(eph, deviceHintKey)
//   key = HKDF-SHA256(ikm = shared, salt = eph.public (65 bytes), info = "appmage-push-hint v1", 32 bytes)
//   AES-256-GCM, 12-byte random nonce, AAD = "<machineId>\n<itemId>"
//   blob = base64url(0x01 | eph.public (65) | nonce (12) | ciphertext | tag (16))
//   plaintext = JSON { title, text, kind } (text at most 300 characters)
//
// Transports, first that works: the machine link (AgentConnectionService.sendPushHints, when the
// agent-manager relay exists) or a direct HTTPS POST to the portal's
// /public/push/v1/machine/hints with this computer's agent token. Delivery is retried briefly
// (2 s, 10 s, 30 s) so a hint sent while the link blinks still arrives within seconds.
import { createECDH, createCipheriv, hkdfSync, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { appmageStateDir } from "../../helpers/user-data-paths.js";

export const HINT_INFO = "appmage-push-hint v1";
const PREVIEW_TEXT_MAX = 300;
const QUEUE_MAX = 200;
const BATCH_MAX = 50;
const SENT_MAX = 20;
const TITLES = { approval: "Assistant needs your approval", question: "The Assistant has a question", result: "The Assistant finished", message: "Message from the Assistant" };

/** Seals a preview to one device's hint key (uncompressed P-256 point, base64url). */
export function sealHint(hintKey, { machineId, id }, preview) {
  const recipient = Buffer.from(String(hintKey), "base64url");
  if (recipient.length !== 65 || recipient[0] !== 4) throw new Error("A hint key is an uncompressed P-256 public key.");
  const eph = createECDH("prime256v1");
  eph.generateKeys();
  const shared = eph.computeSecret(recipient);
  const ephPublic = eph.getPublicKey();
  const key = Buffer.from(hkdfSync("sha256", shared, ephPublic, HINT_INFO, 32));
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(`${machineId}\n${id}`));
  const body = Buffer.concat([cipher.update(JSON.stringify(preview), "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from([1]), ephPublic, nonce, body, cipher.getAuthTag()]).toString("base64url");
}

/** What a sealed preview says (for the device side and tests). */
export async function openSealedHint(ecdh, { machineId, id }, blob) {
  const { createDecipheriv } = await import("node:crypto");
  const raw = Buffer.from(String(blob), "base64url");
  if (raw[0] !== 1) throw new Error("Unknown sealed hint version.");
  const ephPublic = raw.subarray(1, 66);
  const nonce = raw.subarray(66, 78);
  const tag = raw.subarray(raw.length - 16);
  const key = Buffer.from(hkdfSync("sha256", ecdh.computeSecret(ephPublic), ephPublic, HINT_INFO, 32));
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(Buffer.from(`${machineId}\n${id}`));
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(78, raw.length - 16)), decipher.final()]).toString("utf8"));
}

/** HTTPS to the portal's push gateway with this computer's agent token. */
export class PortalHintTransport {
  /**
   * @param {{ getPortalUrl: () => Promise<string>, readToken: () => Promise<string|null>, fetch?: typeof fetch, timeoutMs?: number }} options
   *   getPortalUrl must come from OSSupernet.getPortalUrl() (the one place the URL is resolved).
   */
  constructor({ getPortalUrl, readToken, fetch: fetchImpl = globalThis.fetch, timeoutMs = 10_000 }) {
    this.name = "portal";
    this.getPortalUrl = getPortalUrl;
    this.readToken = readToken;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async send(items) {
    const token = await this.readToken();
    if (!token) throw Object.assign(new Error("This computer is not joined to an AppMage Account."), { unavailable: true });
    const base = String(await this.getPortalUrl()).replace(/\/+$/u, "");
    const res = await this.fetch(`${base}/public/push/v1/machine/hints`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ items }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(body?.message || `The portal refused the hints (${res.status}).`), { status: res.status, retry: res.status === 429 || res.status >= 500 });
    return body;
  }
}

/** Through the machine's link to the portal, when the link offers it (the relay). */
export class AgentLinkHintTransport {
  constructor(getAgentService) {
    this.name = "agent-link";
    this.getAgentService = getAgentService;
  }

  async send(items) {
    const service = await this.getAgentService();
    if (typeof service?.sendPushHints !== "function") throw Object.assign(new Error("The machine link does not carry push hints yet."), { unavailable: true });
    const result = await service.sendPushHints(items);
    if (result === false) throw Object.assign(new Error("The machine link is down."), { unavailable: true });
    return result;
  }
}

/** Tries each transport in order; the first that is available carries the batch. */
export class FirstAvailableTransport {
  constructor(transports) { this.transports = transports; }

  async send(items) {
    let last = null;
    for (const transport of this.transports) {
      try { return await transport.send(items); } catch (error) {
        last = error;
        if (!error?.unavailable) throw error;
      }
    }
    throw last || Object.assign(new Error("No way to reach the portal."), { unavailable: true });
  }
}

export class DeviceChannel {
  /**
   * @param {object} options
   * @param {{ send(items: object[]): Promise<object> }} options.transport
   * @param {() => Promise<Array<{ deviceId: string, hintKey?: string }>|null>} [options.devices]
   *   the devices this computer trusts (its trust list); null = no list, the portal decides
   * @param {() => string} [options.machineId]  this computer's portal machine id (for sealing)
   * @param {() => string} [options.localUser]
   * @param {boolean} [options.trusted]  true only once answers from a device are verified on this
   *   computer (signed by the device's presence key); until then sensitive approvals
   *   do not go to devices
   * @param {boolean} [options.preview]  seal a short preview for devices with a hint key
   */
  constructor({ transport, devices = async () => null, machineId = () => null, localUser = null, trusted = false, preview = true, log = null, retryDelaysMs = [2000, 10_000, 30_000], setTimer = setTimeout } = {}) {
    this.id = "device";
    this.label = "a notification on your phone or browser (AppMage Link); it shows what is waiting and you answer there";
    this.trusted = Boolean(trusted);
    this.local = false;
    this.transport = transport;
    this.devices = devices;
    this.machineId = machineId;
    this.localUser = localUser || (() => (this._user ??= os.userInfo().username));
    this.preview = preview;
    this.log = log;
    this.retryDelaysMs = retryDelaysMs;
    this.setTimer = setTimer;
    this.queue = [];
    this.attempt = 0;
    this.timer = null;
    this.flushing = null;
    this.forOne = new WeakSet(); // hints for one device only: what they find says nothing about the others
    this.reach = null; // null = unknown, else whether the last delivery found a device to wake
    this.sent = []; // the last deliveries, newest last: { id, kind, at, outcome, devices } (no content)
  }

  /** What happened to the last items sent (ConnectedDevicesRpc.status reads it): outcome is
   * "sent" (the portal woke `devices` devices), "no-device" (nobody to wake), "not-joined"
   * (this computer cannot reach the portal), "refused", "retrying" or "gave-up". Ids, never text. */
  recent() { return this.sent.map((entry) => ({ ...entry })); }

  /** The record of one item's delivery, or null. */
  record(id) { const entry = this.sent.findLast((e) => e.id === String(id)); return entry ? { ...entry } : null; }

  _note(hints, outcome, devices = null) {
    for (const [i, hint] of hints.entries()) {
      if (hint?.state !== "open") continue;
      const woke = Array.isArray(devices) ? devices[i] : devices;
      const entry = { id: String(hint.id), kind: hint.kind, at: new Date().toISOString(), outcome, devices: Number.isFinite(Number(woke)) && woke !== null ? Number(woke) : null };
      const old = this.sent.findIndex((e) => e.id === entry.id);
      if (old >= 0) this.sent.splice(old, 1);
      this.sent.push(entry);
    }
    while (this.sent.length > SENT_MAX) this.sent.shift();
  }

  /** Not offered when the last delivery found no device (no phone joined): the router moves on. */
  available() { return this.reach !== false; }

  _previewFor(item) {
    const text = String(item.text || item.request?.description || item.request?.toolName || "").replace(/\s+/gu, " ").trim().slice(0, PREVIEW_TEXT_MAX);
    return { kind: item.kind, title: String(item.title || TITLES[item.kind] || "Assistant").slice(0, 120), text };
  }

  async _hint(item, state) {
    const hint = { kind: item.kind, id: String(item.id), state, localUser: this.localUser(), urgency: item.urgency === "urgent" ? "urgent" : "normal" };
    let devices = null;
    try { devices = await this.devices(); } catch (error) { this.log?.warn?.("DeviceChannel: device list unavailable", { error: error?.message }); }
    // Something a device asked for goes to that one, not to all; one this computer no longer trusts is not among them.
    const own = item.deviceId && (Array.isArray(devices) ? devices.filter((d) => String(d.deviceId) === item.deviceId) : [{ deviceId: item.deviceId }]);
    if (own?.length) { devices = own; this.forOne.add(hint); }
    if (Array.isArray(devices)) hint.devices = devices.map((d) => String(d.deviceId)).filter(Boolean).slice(0, 32);
    const machineId = this.machineId();
    if (state === "open" && this.preview && machineId && Array.isArray(devices)) {
      const preview = this._previewFor(item);
      const sealed = {};
      for (const device of devices) {
        if (!device?.hintKey) continue;
        try { sealed[device.deviceId] = sealHint(device.hintKey, { machineId, id: hint.id }, preview); } catch (error) {
          this.log?.warn?.("DeviceChannel: could not seal for a device", { device: device.deviceId, error: error?.message });
        }
      }
      if (Object.keys(sealed).length) hint.sealed = sealed;
    }
    return hint;
  }

  /** False when no device was woken, so the router need not wait for an answer from one. */
  async deliver(item) {
    const hint = await this._hint(item, "open");
    // A trust list with nobody on it: no device could fetch the content, so none is woken.
    if (Array.isArray(hint.devices) && !hint.devices.length) { this.reach = false; this._note([hint], "no-device", 0); return false; }
    this._enqueue(hint);
    await this._flush();
    return !["no-device", "not-joined", "refused", "gave-up"].includes(this.record(hint.id)?.outcome);
  }

  async withdraw(item) {
    this._enqueue(await this._hint(item, "closed"));
    await this._flush();
  }

  _enqueue(hint) {
    this.queue.push(hint);
    while (this.queue.length > QUEUE_MAX) this.queue.shift();
  }

  async _flush() {
    if (this.flushing) return this.flushing;
    this.flushing = (async () => {
      while (this.queue.length) {
        const batch = this.queue.slice(0, BATCH_MAX);
        try {
          const result = await this.transport.send(batch);
          this.queue.splice(0, batch.length);
          this.attempt = 0;
          const results = Array.isArray(result?.results) ? result.results : [];
          const opened = results.filter((r, i) => batch[i]?.state === "open" && r?.ok !== false && !(this.forOne.has(batch[i]) && !(Number(r.devices) > 0)));
          if (opened.length) this.reach = opened.some((r) => Number(r.devices) > 0);
          batch.forEach((hint, i) => {
            const r = results[i];
            if (r?.ok === false) this._note([hint], "refused");
            else this._note([hint], r && Number(r.devices) === 0 ? "no-device" : "sent", r ? Number(r.devices) : null);
          });
        } catch (error) {
          if (error?.unavailable || error?.retry === false || (error?.status && !error.retry)) {
            // Not joined, or the portal refused these items for good: drop them, keep the rest.
            if (error?.unavailable) this.reach = false;
            this._note(batch, error?.unavailable ? "not-joined" : "refused");
            this.log?.warn?.("DeviceChannel: hints not sent", { error: error?.message, count: batch.length });
            this.queue.splice(0, batch.length);
            continue;
          }
          this._note(this.queue, "retrying");
          this._retryLater(error);
          return;
        }
      }
    })().finally(() => { this.flushing = null; });
    return this.flushing;
  }

  _retryLater(error) {
    if (this.timer) return;
    const delay = this.retryDelaysMs[this.attempt];
    if (delay == null) {
      this.log?.warn?.("DeviceChannel: giving up on hints after retries", { error: error?.message, count: this.queue.length });
      this._note(this.queue, "gave-up");
      this.queue = [];
      this.attempt = 0;
      return;
    }
    this.attempt += 1;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this._flush().catch(() => {});
    }, delay);
    this.timer?.unref?.();
  }
}

/**
 * The channel as the Assistant wires it: portal URL from OSSupernet, the agent token of a computer
 * joined by this user, the machine link first when it carries hints.
 * @param {{ appServer: object, log?: object, uid?: number, devices?: Function, trusted?: boolean }} options
 */
export function createDeviceChannel({ appServer, log = null, uid = typeof process.getuid === "function" ? process.getuid() : 1000, devices, trusted = false } = {}) {
  const service = async (name) => { try { return await appServer.getService(name); } catch { return null; } };
  const enrollment = { machineId: null };
  const readEnrollment = async () => {
    try {
      const cfg = JSON.parse(await readFile(path.join(appmageStateDir(), "agent-config.json"), "utf8"));
      enrollment.machineId = cfg?.machineId || null;
    } catch { /* not joined as this user */ }
  };
  readEnrollment();
  const transport = new FirstAvailableTransport([
    new AgentLinkHintTransport(() => service("AgentConnectionService")),
    new PortalHintTransport({
      getPortalUrl: async () => (await service("OSSupernet")).getPortalUrl(),
      readToken: async () => {
        try { return (await readFile(path.join(appmageStateDir(), "agent-token"), "utf8")).trim() || null; } catch { return null; }
      },
    }),
  ]);
  return new DeviceChannel({ transport, log, devices, trusted, machineId: () => enrollment.machineId });
}
