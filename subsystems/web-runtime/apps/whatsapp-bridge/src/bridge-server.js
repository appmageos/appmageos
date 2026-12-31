import net from "net";
import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import { EventEmitter } from "events";
import { Logger, idPath, writeAtomic } from "../../user-session-server/src/runtime-kit/index.js";
import { BridgeProviderStore } from "./BridgeProviderStore.js";

const log = Logger.getLogger("whatsapp-bridge", "BridgeServer");

// --- Diagnostic instrumentation (Part 2 A/B evidence collection) ---------
// Enabled with APPMAGE_WA_DIAG=1. Emits structured, body-free records for
// every history/message provider event plus a 5-stage newest-timestamp
// tracker. Identity is switched with APPMAGE_WA_IDENTITY=web|desktop.
// APPMAGE_WA_DIAG=1 -> structured summary events. =2 -> ALSO a complete raw
// capture of every Baileys event batch + every decoded WhatsApp stanza, into
// a JSONL file. Message *bodies* (what people typed) and crypto/media bytes
// are redacted; every structural field, JID, timestamp, flag, name, pushName,
// verifiedBizName, pin/archive/mute/unread state, syncType, progress, etc. is
// kept verbatim.
const WA_DIAG_LEVEL = process.env.APPMAGE_WA_DIAG === "2" ? 2 : (process.env.APPMAGE_WA_DIAG === "1" ? 1 : 0);
const WA_DIAG = WA_DIAG_LEVEL >= 1;
const WA_DIAG_DEEP = WA_DIAG_LEVEL >= 2;
// proto.WebMessageInfo.StubType.REVOKE and proto.Message.ProtocolMessage.Type REVOKE / MESSAGE_EDIT (WAProto).
const WA_STUB_REVOKE = 1;
const WA_PROTOCOL_REVOKE = 0;
const WA_PROTOCOL_MESSAGE_EDIT = 14;
const WA_IDENTITY = (process.env.APPMAGE_WA_IDENTITY || "web").toLowerCase();
const RUNTIME_DIR = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`;
const WA_DIAG_FILE = process.env.APPMAGE_WA_DIAG_FILE || `${RUNTIME_DIR}/appmage/whatsapp/wa-diag.log`;
const WA_DEEP_FILE = process.env.APPMAGE_WA_DEEP_FILE || `${RUNTIME_DIR}/appmage/whatsapp/wa-deep.jsonl`;
let diagStream = null;
const getDiagStream = () => {
  if (!diagStream && WA_DIAG) {
    try {
      diagStream = fs.createWriteStream(WA_DIAG_FILE, { flags: "a" });
    } catch {}
  }
  return diagStream;
};

const diag = (event, fields) => {
  if (!WA_DIAG) return;
  const line = `WA_DIAG ${new Date().toISOString()} ${event} ${(() => { try { return JSON.stringify(fields); } catch { return "{}"; } })()}`;
  try { process.stderr.write(line + "\n"); } catch {}
  try {
    const stream = getDiagStream();
    if (stream) stream.write(line + "\n");
  } catch {}
};

// Keys whose value is free-text a person typed / crypto material -> redact
// content, keep length. Everything else (identities, flags, names) is kept.
const WA_REDACT_KEYS = new Set([
  "conversation", "text", "caption", "vcard", "comment", "selectedDisplayText",
  "hydratedContentText", "hydratedTitleText", "hydratedFooterText",
  "description", "title", "footer", "body", "matchedText", "canonicalUrl",
  "jpegThumbnail", "pngThumbnail", "thumbnail", "thumbnailDirectPath",
  "fileSha256", "fileEncSha256", "mediaKey", "mediaKeyTimestamp",
  "streamingSidecar", "waveform", "midQualityFileSha256", "firstFrameSidecar",
  "scanLengths", "scansSidecar", "staticUrl", "directPath", "url",
  "encPollVote", "encReactionTargetMessageKey", "secretEncKey",
  "identityKey", "signedPreKey", "preKey", "advSecretKey", "noiseKey",
  "signalIdentities", "pairingEphemeralKeyPair", "signedIdentityKey",
  "signedPreKeyId", "registration", "myAppStateKeyId"
]);
const waDeepSerialize = (val, keyName = "", depth = 0) => {
  if (depth > 40) return "[maxdepth]";
  if (val == null) return val;
  const t = typeof val;
  if (t === "bigint") return val.toString();
  if (t === "function") return undefined;
  if (t === "string") {
    return WA_REDACT_KEYS.has(keyName) && val.length > 0 ? `[redacted:${val.length}]` : val;
  }
  if (t === "number" || t === "boolean") return val;
  if (ArrayBuffer.isView(val) || val instanceof ArrayBuffer) {
    return { $bytes: val.byteLength ?? val.length ?? 0 };
  }
  // Long.js (timestamps): { low, high, unsigned } or has toNumber
  if (t === "object" && (typeof val.toNumber === "function") && "low" in val && "high" in val) {
    try { return Number(val.toString()); } catch { return { $long: [val.low, val.high] }; }
  }
  if (Array.isArray(val)) {
    // Cap huge arrays but note the real length.
    const cap = 5000;
    const out = val.slice(0, cap).map(v => waDeepSerialize(v, keyName, depth + 1));
    if (val.length > cap) out.push(`[+${val.length - cap} more]`);
    return out;
  }
  if (t === "object") {
    if (WA_REDACT_KEYS.has(keyName)) return { $redactedObject: true };
    const out = {};
    for (const k of Object.keys(val)) {
      const s = waDeepSerialize(val[k], k, depth + 1);
      if (s !== undefined) out[k] = s;
    }
    return out;
  }
  return String(val);
};
let deepStream = null;
const getDeepStream = () => {
  if (!deepStream && WA_DIAG_DEEP) {
    try {
      deepStream = fs.createWriteStream(WA_DEEP_FILE, { flags: "a" });
    } catch {}
  }
  return deepStream;
};

const deepDump = (kind, payload) => {
  if (!WA_DIAG_DEEP) return;
  try {
    const rec = { t: new Date().toISOString(), kind, data: waDeepSerialize(payload) };
    const stream = getDeepStream();
    if (stream) stream.write(JSON.stringify(rec) + "\n");
  } catch (err) {
    try {
      const stream = getDeepStream();
      if (stream) stream.write(JSON.stringify({ t: new Date().toISOString(), kind, error: String(err) }) + "\n");
    } catch {}
  }
};
const jidDomainHistogram = (jids) => {
  const h = {};
  for (const j of jids) {
    const d = typeof j === "string" && j.includes("@") ? j.split("@")[1] : "none";
    h[d] = (h[d] || 0) + 1;
  }
  return h;
};
// WhatsApp hands us privacy-masked identifiers like "+91∙∙∙∙∙∙∙∙75" (and
// occasionally a bare "+<digits>") in fields where a real display name is
// expected -- notably verifiedBizName on BIZ_PRIVACY stub messages and the
// self chat. Those must never be persisted as a name: they are not names,
// and they overwrite good data. Returns true for anything that is only
// punctuation/digits/mask glyphs and therefore useless as a label.
const MASK_GLYPHS = /[•∙·‧・･*x]/i;
const isMaskedOrPhoneName = (s) => {
  if (!s || typeof s !== "string") return false;
  const t = s.trim();
  if (!t) return false;
  if (MASK_GLYPHS.test(t) && /\d/.test(t)) return true;      // "+91∙∙∙∙∙∙76"
  if (/^\+?[\d\s().-]+$/.test(t)) return true;                // bare phone number
  return false;
};
const cleanName = (s) => (s && !isMaskedOrPhoneName(s) ? String(s).trim() : null);

const tsRange = (list, get) => {
  let min = null, max = null;
  for (const item of list) {
    const t = Number(get(item)) || 0;
    if (!t) continue;
    if (min === null || t < min) min = t;
    if (max === null || t > max) max = t;
  }
  return { min, max };
};

// The ending of a received file, by its type. The sender chooses the type too: one that is not here gets "bin".
const MEDIA_ENDINGS = Object.freeze({
  "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/heic": "heic", "image/heif": "heif", "image/avif": "avif", "image/bmp": "bmp", "image/tiff": "tiff",
  "video/mp4": "mp4", "video/3gpp": "3gp", "video/quicktime": "mov", "video/webm": "webm", "video/x-matroska": "mkv",
  "audio/ogg": "ogg", "audio/opus": "opus", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/aac": "aac", "audio/amr": "amr", "audio/wav": "wav", "audio/x-wav": "wav", "audio/flac": "flac",
  "application/pdf": "pdf", "application/zip": "zip", "application/rtf": "rtf", "application/json": "json", "application/epub+zip": "epub",
  "application/msword": "doc", "application/vnd.ms-excel": "xls", "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.oasis.opendocument.text": "odt", "application/vnd.oasis.opendocument.spreadsheet": "ods", "application/vnd.oasis.opendocument.presentation": "odp",
  "text/plain": "txt", "text/csv": "csv", "text/vcard": "vcf", "text/x-vcard": "vcf", "text/calendar": "ics",
});
const mediaEnding = (type) => {
  const name = String(type || "").split(";")[0].trim().toLowerCase();
  return Object.hasOwn(MEDIA_ENDINGS, name) ? MEDIA_ENDINGS[name] : "bin";
};

export class WhatsAppBridgeEngine extends EventEmitter {
  constructor({ accountId, stateDir }) {
    super();
    this.accountId = accountId;
    this.stateDir = stateDir || idPath(path.join(os.homedir(), ".local", "share", "appmage", "whatsapp"), accountId);
    this.mediaDir = path.join(os.homedir(), ".local", "share", "appmage", "chat", "media");
    this.status = "disconnected"; // "disconnected" | "connecting" | "qr_ready" | "connected" | "logged_out"
    this.qrCode = null;
    this.qrDataUrl = null;
    this.user = null;
    this.sock = null;
    this.baileysModule = null;
    this.providerStore = null;
    this._blocklist = new Set();
    this._contactsStore = new Map();
    this._chatsStore = new Map();
    this._messagesCache = new Map(); // jid -> array of formatted messages
    this._rawMessagesCache = new Map(); // provider message id -> Baileys WAMessage (bounded, memory only)
    this._groupMetadataCache = new Map();
    this._lidToPn = new Map();
    this._pnToLid = new Map();
    this.historySync = { state: "idle", phases: {}, lastEventAt: null };
    this.connectionDiagnostic = null;
    this._placeholderResendQueue = [];
    this._placeholderResendQueued = new Set();
    this._placeholderResendActive = false;
    // Reconnects back off (3 s doubling to 5 min), pause while the OS says it is offline,
    // and run at once (backoff reset) when it is back. The session server relays the state.
    this._reconnectAttempt = 0;
    this._networkOffline = false;
    this._wantConnected = false;
    /** A QR code was shown, and the session server has not yet taken in who scanned it. */
    this.newLink = false;
    this._newLinkNoted = false;
  }

  get _newLinkFile() { return path.join(this.stateDir, "new-link"); }

  /**
   * Noted before a QR code is shown, in the state folder: whoever scans it may have another number, and this program or
   * the session server may end before that is known there.
   */
  async _noteNewLink() {
    this.newLink = true;
    if (this._newLinkNoted) return;
    try {
      await fs.promises.writeFile(this._newLinkFile, new Date().toISOString(), { mode: 0o600 });
      this._newLinkNoted = true;
    } catch (error) { log.warn("A new link could not be noted; it is known until this program ends", { error: error?.message }); }
  }

  /** The session server knows whose number was linked. */
  async linkSettled() {
    await fs.promises.rm(this._newLinkFile, { force: true });
    this.newLink = this._newLinkNoted = false;
    return { success: true };
  }

  /** The wait before reconnect attempt n: 3 s, 6 s, 12 s ... at most 5 minutes. */
  static reconnectDelayMs(attempt) {
    return Math.min(WhatsAppBridgeEngine.RECONNECT_MAX_MS, WhatsAppBridgeEngine.RECONNECT_BASE_MS * 2 ** Math.max(0, Math.min(20, attempt)));
  }

  /** Schedules the next reconnect, unless one is pending or the machine is offline (it waits for setNetwork). */
  _scheduleReconnect() {
    if (this._reconnectTimer || this._networkOffline || !this._wantConnected) return false;
    const delay = WhatsAppBridgeEngine.reconnectDelayMs(this._reconnectAttempt++);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._startBaileysSession().catch(() => {});
    }, delay);
    this._reconnectTimer?.unref?.();
    return true;
  }

  /** The OS connectivity signal: offline pauses reconnects; back online reconnects now. */
  setNetwork({ online } = {}) {
    const wasOffline = this._networkOffline;
    this._networkOffline = online === false;
    if (this._networkOffline) {
      if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
      return { online: false, status: this.status };
    }
    if (wasOffline && this._wantConnected && this.status !== "connected" && this.status !== "logged_out") {
      if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
      this._reconnectAttempt = 0;
      this._startBaileysSession().catch(() => {});
      return { online: true, reconnecting: true, status: this.status };
    }
    return { online: true, status: this.status };
  }

  async init(isTest = false) {
    await fs.promises.mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await fs.promises.mkdir(this.mediaDir, { recursive: true, mode: 0o755 });
    this.newLink = this._newLinkNoted = await fs.promises.access(this._newLinkFile).then(() => true, () => false);

    this.providerStore = new BridgeProviderStore(this.stateDir);
    if (!isTest && process.env.NODE_ENV !== "test" && !process.env.APPMAGE_TEST_ENV) {
      await this.providerStore.init();
    }

    // Rehydrate the durable LID<->PN map so realtime @lid messages
    // canonicalize to the same conversation as PN history after a restart.
    try {
      const { lidToPn, pnToLid } = this.providerStore.loadJidMap();
      this._lidToPn = lidToPn;
      this._pnToLid = pnToLid;
      diag("jidmap.loaded", { count: lidToPn.size });
    } catch {}

    if (isTest || process.env.NODE_ENV === "test" || process.env.APPMAGE_TEST_ENV) {
      this.baileysModule = null;
      return;
    }
    try {
      this.baileysModule = await import("@whiskeysockets/baileys");
    } catch {
      this.baileysModule = null;
    }
  }

  async pair() {
    if (this.status === "connected") return this.getStatus();
    if (this.status === "connecting" && this._isStarting) return this.getStatus();

    this.status = "connecting";
    this.emit("connection-state", { status: this.status });

    if (this.baileysModule) {
      await this._startBaileysSession();
      for (let i = 0; i < 30; i++) {
        if (this.qrCode || this.status === "connected" || this.status === "qr_ready") break;
        await new Promise(r => setTimeout(r, 100));
      }
      return this.getStatus();
    } else {
      return this._startSimulatedSession();
    }
  }

  async connect() {
    if (this.status === "connected" || this.status === "connecting") return this.getStatus();
    // Offline: remember that a connection is wanted; setNetwork({ online: true }) starts it.
    if (this._networkOffline && this.baileysModule) { this._wantConnected = true; return this.getStatus(); }
    return this.pair();
  }

  async disconnect() {
    this._wantConnected = false;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this.sock?.end) {
      try { this.sock.end(); } catch {}
    }
    this.sock = null;
    this.status = "disconnected";
    this.emit("connection-state", { status: this.status });
    return { success: true };
  }

  async logout() {
    this._wantConnected = false;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this.sock?.logout) {
      try { await this.sock.logout(); } catch {}
    }
    this.sock = null;
    this.status = "logged_out";
    this.user = null;
    this.qrCode = null;
    this.qrDataUrl = null;
    try {
      await fs.promises.rm(this.stateDir, { recursive: true, force: true });
      await fs.promises.mkdir(this.stateDir, { recursive: true, mode: 0o700 }); // the next code notes its link in it
    } catch {}
    this.newLink = this._newLinkNoted = false; // until the next QR code
    this.emit("connection-state", { status: this.status });
    return { success: true };
  }

  async resetPairingLocally() {
    await this.disconnect();
    // This intentionally does not call sock.logout(): it forgets only this
    // machine's local companion credentials and never mutates WhatsApp.
    await fs.promises.rm(this.stateDir, { recursive: true, force: true });
    await fs.promises.mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    this.newLink = this._newLinkNoted = false; // until the next QR code
    this.authState = null;
    this.saveCreds = null;
    this.user = null;
    this.qrCode = null;
    this.qrDataUrl = null;
    this.historySync = { state: "idle", phases: {}, lastEventAt: null };
    this.status = "disconnected";
    await this._startBaileysSession();
    for (let i = 0; i < 150; i++) {
      if (this.qrCode || this.status === "qr_ready" || this.status === "connected") break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!this.qrCode && this.status !== "connected") {
      throw new Error("WhatsApp did not provide a pairing QR code");
    }
    return this.getStatus();
  }

  async _generateQrDataUrl(qrString) {
    if (!qrString) return null;
    try {
      const qrcode = (await import("qrcode")).default || await import("qrcode");
      return await qrcode.toDataURL(qrString, { margin: 2, scale: 6 });
    } catch {
      return null;
    }
  }

  /**
   * True when a message is chat activity a person sees: content that is not a protocol message, reaction or key
   * distribution. A system stub with no content (messageStubType only: encryption and Business privacy notices)
   * is not. A real message whose content is not decrypted yet still is (its content is asked for again).
   */
  isChatActivity(msg) {
    const m = this.normalizeMessageContent(msg?.message);
    if (!m) return !msg?.messageStubType;
    return !(m.protocolMessage || m.reactionMessage || m.senderKeyDistributionMessage);
  }

  /**
   * The readable text of a message body or edit payload: text, or the caption of a photo, video or document.
   * null (not "") when there is none, so an unreadable edit never blanks a message (Chat usage.md, Behaviour > Edits).
   */
  messageText(message) {
    const m = this.normalizeMessageContent(message);
    if (!m) return null;
    const text = m.conversation ?? m.extendedTextMessage?.text ?? m.imageMessage?.caption
      ?? m.videoMessage?.caption ?? m.documentMessage?.caption ?? null;
    return typeof text === "string" ? text : null;
  }

  /**
   * Chat events a Baileys `messages.update` entry stands for (Chat usage.md, Behaviour > Deletes and edits made
   * elsewhere). Baileys turns a REVOKE protocol message into {message: null, messageStubType: REVOKE} and an edit
   * into {message: {editedMessage: {message}}}, both keyed by the target message's id.
   */
  messageUpdateEvents({ key, update } = {}) {
    if (!key?.id || !update) return [];
    const conversationId = key.remoteJid ? this.canonicalJid(key.remoteJid) : null;
    const out = [];
    if (update.status === 0 && key.fromMe) {
      // The server refused our message (Baileys: ERROR, from a negative acknowledgement).
      out.push({ event: "message-status-updated", data: { providerMessageId: key.id, conversationId, status: "failed" } });
    } else if (update.status > 1) {
      const status = (update.status === 4 || update.status === 5) ? "read" : (update.status === 3 ? "delivered" : "sent");
      out.push({ event: "message-status-updated", data: { providerMessageId: key.id, conversationId, status } });
    }
    if (update.messageStubType === WA_STUB_REVOKE) {
      out.push({ event: "message-deleted", data: { providerMessageId: key.id, conversationId, scope: "everyone" } });
      return out;
    }
    if (update.message) {
      const text = this.messageText(update.message.editedMessage?.message || update.message);
      if (text !== null) out.push({ event: "message-edited", data: { providerMessageId: key.id, conversationId, text } });
    }
    return out;
  }

  /**
   * Chat events for a received message that is itself a delete or edit, or that already arrives revoked: a revoked
   * history stub, a message whose revoke was merged into it in the same Baileys batch, or a REVOKE/MESSAGE_EDIT
   * protocol message replayed in history (live ones reach us as messages.update instead). [] for anything else.
   */
  protocolEvents(msg) {
    if (!msg?.key?.id || !msg.key.remoteJid) return [];
    const conversationId = this.canonicalJid(msg.key.remoteJid);
    if (msg.messageStubType === WA_STUB_REVOKE && !msg.message) {
      return [{ event: "message-deleted", data: { providerMessageId: msg.key.id, conversationId, scope: "everyone" } }];
    }
    const p = this.normalizeMessageContent(msg.message)?.protocolMessage;
    if (!p?.key?.id) return [];
    if (p.type === WA_PROTOCOL_REVOKE || p.type === "REVOKE") {
      return [{ event: "message-deleted", data: { providerMessageId: p.key.id, conversationId, scope: "everyone" } }];
    }
    if (p.type === WA_PROTOCOL_MESSAGE_EDIT || p.type === "MESSAGE_EDIT") {
      const text = this.messageText(p.editedMessage);
      if (text !== null) return [{ event: "message-edited", data: { providerMessageId: p.key.id, conversationId, text } }];
    }
    return [];
  }

  normalizeMessageContent(message) {
    if (!message) return null;
    let m = this.baileysModule?.normalizeMessageContent?.(message) || message;
    let iterations = 0;
    // Generic single-child unwrappers -- every wrapper WhatsApp has shipped
    // that simply nests `.message` inside a named key. Covers current and
    // future variants without a growing if/else ladder.
    const NEST_KEYS = [
      "ephemeralMessage", "viewOnceMessage", "viewOnceMessageV2",
      "viewOnceMessageV2Extension", "documentWithCaptionMessage",
      "groupMentionedMessage", "deviceSentMessage", "editedMessage"
    ];
    while (m && iterations++ < 12) {
      let advanced = false;
      for (const key of NEST_KEYS) {
        if (m[key]?.message && m[key].message !== m) {
          m = m[key].message;
          advanced = true;
          break;
        }
      }
      if (advanced) continue;
      // A protocolMessage (REVOKE, MESSAGE_EDIT, ...) is not unwrapped: an edit is a change to another message,
      // never a new one (Chat usage.md, Behaviour > Edits); protocolEvents() maps it.
      if (m.interactiveMessage?.header) {
        const header = m.interactiveMessage.header;
        m = {
          conversation: m.interactiveMessage.body?.text || "",
          imageMessage: header.imageMessage,
          videoMessage: header.videoMessage,
          documentMessage: header.documentMessage,
          locationMessage: header.locationMessage
        };
      } else if (m.templateMessage?.hydratedTemplate) {
        const tmpl = m.templateMessage.hydratedTemplate;
        m = {
          conversation: tmpl.hydratedContentText || "",
          imageMessage: tmpl.imageMessage,
          videoMessage: tmpl.videoMessage,
          documentMessage: tmpl.documentMessage,
          locationMessage: tmpl.locationMessage
        };
      } else if (m.templateMessage?.hydratedFourRowTemplate) {
        const tmpl = m.templateMessage.hydratedFourRowTemplate;
        m = {
          conversation: tmpl.hydratedContentText || "",
          imageMessage: tmpl.imageMessage,
          videoMessage: tmpl.videoMessage,
          documentMessage: tmpl.documentMessage,
          locationMessage: tmpl.locationMessage
        };
      } else {
        break;
      }
    }
    return m;
  }

  // Strip a device suffix (12345:6@s.whatsapp.net -> 12345@s.whatsapp.net).
  stripDevice(jid) {
    if (typeof jid !== "string" || !jid.includes("@")) return jid;
    const [user, server] = jid.split("@");
    return `${user.split(":")[0]}@${server}`;
  }

  // Canonical conversation/identity JID. Groups and PN JIDs pass through
  // (device-stripped). A @lid resolves to its PN JID when we've learned the
  // mapping, so realtime @lid traffic lands on the same conversation as PN
  // history. Unknown @lid stays as-is (still a valid, if temporary, key).
  canonicalJid(jid) {
    if (typeof jid !== "string" || !jid) return jid;
    const stripped = this.stripDevice(jid);
    if (stripped.endsWith("@lid")) {
      const pn = this._lidToPn.get(stripped) || this._lidToPn.get(jid);
      if (pn) return this.stripDevice(pn);
    }
    return stripped;
  }

  _recordJidMapping(lid, pn) {
    if (!lid || !pn) return;
    const L = this.stripDevice(lid);
    const P = this.stripDevice(pn);
    if (!L.endsWith("@lid")) return;
    this._lidToPn.set(L, P);
    this._pnToLid.set(P, L);
    this.providerStore?.saveJidMapping(L, P);
  }

  async _getGroupMetadata(jid) {
    if (!this.sock || typeof this.sock.groupMetadata !== "function") return null;
    const cached = this._groupMetadataCache.get(jid);
    if (cached && (Date.now() - cached.cachedAt < 300000)) {
      return cached.metadata;
    }
    try {
      const meta = await this.sock.groupMetadata(jid);
      if (meta) {
        this._groupMetadataCache.set(jid, { metadata: meta, cachedAt: Date.now() });
      }
      return meta;
    } catch {
      return null;
    }
  }

  getStatus() {
    return {
      accountId: this.accountId,
      status: this.status,
      qrCode: this.qrCode,
      qrDataUrl: this.qrDataUrl || null,
      user: this.user,
      isPaired: Boolean(this.user || this.status === "connected"),
      newLink: this.newLink,
      historySync: this.historySync,
      connectionDiagnostic: this.connectionDiagnostic
    };
  }

  // Best-effort display name for a conversation whose title is still a
  // placeholder. Tries, in order: local contact store (name/verifiedName),
  // WhatsApp Business profile, and onWhatsApp() verifiedName. Bounded, only
  // called on demand (conversation open) -- never in a loop.
  async resolveDisplayName({ jid }) {
    if (!jid || !this.sock) return { name: null };
    const canon = this.canonicalJid(jid);
    const rec = this._contactsStore?.get(canon) || this._contactsStore?.get(jid)
      || (jid.endsWith("@lid") ? this._contactsStore?.get(this._lidToPn.get(this.stripDevice(jid))) : null);
    const fromStore = rec && (rec.verifiedName || (rec.name && !rec.name.startsWith("+")) || rec.notify);
    if (fromStore) return { name: fromStore, source: "store", verified: Boolean(rec.verifiedName) };

    // Business profile (works for @lid business JIDs too).
    try {
      if (typeof this.sock.getBusinessProfile === "function") {
        const bp = await this.sock.getBusinessProfile(canon);
        // Some Baileys builds expose the registered name here; keep whatever
        // string-ish name field is present.
        const bn = bp?.name || bp?.businessName || bp?.verifiedName || null;
        if (bn) return { name: bn, source: "businessProfile", verified: true };
      }
    } catch {}

    // onWhatsApp verifiedName (needs a phone-number form).
    try {
      const digits = canon.endsWith("@s.whatsapp.net") ? canon.split("@")[0].split(":")[0].replace(/[^0-9]/g, "")
        : (rec?.phone ? rec.phone.replace(/[^0-9]/g, "") : null);
      if (digits && typeof this.sock.onWhatsApp === "function") {
        const r = (await this.sock.onWhatsApp(digits))?.[0];
        if (r?.verifiedName) return { name: r.verifiedName, source: "onWhatsApp", verified: true };
      }
    } catch {}
    return { name: null };
  }

  // DEEP CAPTURE (APPMAGE_WA_DIAG=2): after the sync has had time to settle,
  // run every relevant on-demand Baileys API against a representative, bounded
  // set of JIDs so we can see exactly what each returns (profile pictures,
  // business profiles, onWhatsApp verifiedName, status, group metadata).
  async _runDeepProbes() {
    if (!this.sock) return;
    const chats = Array.from(this._chatsStore?.values?.() || []);
    const contacts = Array.from(this._contactsStore?.values?.() || []);
    const pick = (arr, pred, n) => arr.filter(pred).slice(0, n);
    const directPn = pick(chats, c => c.id?.endsWith("@s.whatsapp.net") && !c.isGroup, 4).map(c => c.id);
    const lidChats = pick(chats, c => c.id?.endsWith("@lid"), 4).map(c => c.id);
    const groups = pick(chats, c => c.id?.endsWith("@g.us"), 3).map(c => c.id);
    const bizGuess = pick(contacts, c => c.verifiedName || (c.name && !c.name.startsWith("+")), 4).map(c => c.id);
    const probeJids = [...new Set([...directPn, ...lidChats, ...bizGuess])];
    deepDump("probes.begin", { directPn, lidChats, groups, bizGuess, chatStoreSize: chats.length, contactStoreSize: contacts.length });

    const safe = async (label, jid, fn) => {
      try { deepDump(`probe:${label}`, { jid, result: await fn() }); }
      catch (e) { deepDump(`probe:${label}`, { jid, error: e?.output?.statusCode ?? e?.status ?? String(e?.message || e) }); }
      await new Promise(r => setTimeout(r, 400));
    };
    for (const jid of probeJids) {
      await safe("profilePictureUrl", jid, () => this.sock.profilePictureUrl(jid, "image"));
      await safe("getBusinessProfile", jid, () => this.sock.getBusinessProfile?.(jid));
      await safe("fetchStatus", jid, () => this.sock.fetchStatus?.(jid));
      const digits = jid.split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
      if (digits && jid.endsWith("@s.whatsapp.net")) {
        await safe("onWhatsApp", jid, () => this.sock.onWhatsApp?.(digits));
      }
    }
    for (const gid of groups) {
      await safe("groupMetadata", gid, () => this.sock.groupMetadata?.(gid));
    }
    // Dump the bridge's own accumulated stores so we can compare against raw.
    deepDump("store.chats", chats);
    deepDump("store.contacts", contacts);
    deepDump("store.jidMap", Object.fromEntries(this._lidToPn || []));
    deepDump("store.historySync", this.historySync);
    deepDump("probes.done", { probed: probeJids.length, groups: groups.length });
  }

  async resyncAppState({ collections } = {}) {
    if (!this.sock?.resyncAppState) return { ok: false, error: "no resyncAppState" };
    const names = Array.isArray(collections) && collections.length
      ? collections
      : ["critical_block", "critical_unblock_low", "regular_high", "regular_low", "regular"];
    const out = {};
    for (const name of names) {
      try {
        await this.sock.resyncAppState([name], true);
        out[name] = "ok";
      } catch (e) {
        out[name] = String(e?.output?.statusCode ?? e?.message ?? e);
      }
      deepDump("resyncAppState.collection", { name, result: out[name] });
      await new Promise(r => setTimeout(r, 600));
    }
    deepDump("resyncAppState.done", {
      collections: out,
      chatsWithPin: Array.from(this._chatsStore?.values?.() || []).filter(c => c.pinned).map(c => ({ id: c.id, pinned: c.pinned })),
      chatStoreSize: this._chatsStore?.size ?? 0,
    });
    return out;
  }

  async onWhatsApp({ phone }) {
    if (!phone) return null;
    const cleanPhone = phone.replace(/[^\d]/g, "");
    if (this.sock?.onWhatsApp) {
      try {
        const results = await this.sock.onWhatsApp(cleanPhone);
        return results?.[0] || null;
      } catch (err) {
        log.warn("onWhatsApp error:", err.message);
      }
    }
    return { jid: `${cleanPhone}@s.whatsapp.net`, exists: true };
  }

  allocateMessageId() {
    if (this.baileysModule?.generateMessageIDV2) {
      return this.baileysModule.generateMessageIDV2(this.sock?.user?.id);
    }
    if (this.baileysModule?.generateMessageID) {
      return this.baileysModule.generateMessageID();
    }
    return "3EB0" + crypto.randomBytes(18).toString("hex").toUpperCase();
  }

  async sendMessage({ conversationId, text, quotedMessageId, mentions, attachments, messageId }) {
    if (this.status !== "connected") {
      throw new Error(`WhatsApp bridge not connected (state: ${this.status})`);
    }

    const sendId = messageId || this.allocateMessageId();
    const timestamp = new Date().toISOString();

    if (this.baileysModule && this.sock?.sendMessage) {
      const jid = conversationId.includes("@") ? conversationId : `${conversationId}@s.whatsapp.net`;
      const msgOptions = { messageId: sendId };
      if (mentions && Array.isArray(mentions)) {
        msgOptions.mentions = mentions;
      }
      if (quotedMessageId) {
        const quoted = this.providerStore?.getRawMessage(quotedMessageId) || this._rawMessagesCache.get(quotedMessageId);
        if (quoted) msgOptions.quoted = quoted;
      }
      
      const payload = { text };
      const res = await this.sock.sendMessage(jid, payload, msgOptions);
      if (res) this.providerStore?.saveRawMessage(res);
      return {
        providerMessageId: res?.key?.id || sendId,
        conversationId: jid,
        timestamp,
        status: "sent"
      };
    }

    return {
      providerMessageId: sendId,
      conversationId,
      timestamp,
      status: "sent"
    };
  }

  async editMessage({ conversationId, messageKey, text }) {
    if (this.status !== "connected" || !this.sock?.sendMessage) throw new Error("WhatsApp bridge not connected");
    if (!conversationId || !messageKey) throw new Error("Exact conversationId and messageKey are required");
    const jid = conversationId.includes("@") ? conversationId : `${conversationId}@s.whatsapp.net`;
    const key = typeof messageKey === "string" ? { remoteJid: jid, id: messageKey, fromMe: true } : messageKey;
    const res = await this.sock.sendMessage(jid, { text: text || "", edit: key });
    return { success: true, status: "sent", providerMessageId: res?.key?.id || key.id };
  }

  async sendMedia({ conversationId, type, filePath, caption = "", ptt = false, fileName, mimetype, messageId }) {
    if (this.status !== "connected" && !this.isTest) {
      throw new Error(`WhatsApp bridge not connected (state: ${this.status})`);
    }
    if (!(await fs.promises.access(filePath).then(() => true).catch(() => false))) {
      throw new Error(`Media file not found: ${filePath}`);
    }

    const jid = conversationId.includes("@") ? conversationId : `${conversationId}@s.whatsapp.net`;
    const buffer = await fs.promises.readFile(filePath);
    const sendId = messageId || `wa_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const timestamp = new Date().toISOString();

    if (this.sock?.sendMessage) {
      let content = {};
      if (type === "image") {
        content = { image: buffer, caption, mimetype: mimetype || "image/jpeg" };
      } else if (type === "video") {
        content = { video: buffer, caption, mimetype: mimetype || "video/mp4" };
      } else if (type === "audio" || type === "voice") {
        content = { audio: buffer, ptt: Boolean(ptt || type === "voice"), mimetype: mimetype || "audio/ogg; codecs=opus" };
      } else {
        content = { document: buffer, mimetype: mimetype || "application/octet-stream", fileName: fileName || path.basename(filePath), caption };
      }

      const res = await this.sock.sendMessage(jid, content, { messageId: sendId });
      if (res) this.providerStore?.saveRawMessage(res);
      return {
        providerMessageId: res?.key?.id || sendId,
        conversationId: jid,
        timestamp,
        status: "sent"
      };
    }

    return {
      providerMessageId: sendId,
      conversationId: jid,
      timestamp,
      status: "sent"
    };
  }

  async sendReaction({ conversationId, messageKey, emoji }) {
    if (this.status !== "connected" || !this.sock?.sendMessage) throw new Error("WhatsApp bridge not connected");
    if (!conversationId || !messageKey) throw new Error("conversationId and messageKey are required");
    {
      const jid = conversationId.includes("@") ? conversationId : `${conversationId}@s.whatsapp.net`;
      await this.sock.sendMessage(jid, {
        react: {
          text: emoji || "",
          key: typeof messageKey === "string" ? { remoteJid: jid, id: messageKey } : messageKey
        }
      });
      return { success: true };
    }
  }

  async deleteMessage({ conversationId, messageKey }) {
    if (this.status !== "connected" || !this.sock?.sendMessage) throw new Error("WhatsApp bridge not connected");
    if (!conversationId || !messageKey) throw new Error("Exact conversationId and messageKey are required");
    {
      const jid = conversationId.includes("@") ? conversationId : `${conversationId}@s.whatsapp.net`;
      const key = typeof messageKey === "string" ? { remoteJid: jid, id: messageKey, fromMe: true } : messageKey;
      await this.sock.sendMessage(jid, { delete: key });
      return { success: true };
    }
  }

  async pinMessage({ conversationId, messageKey, pinned = true, duration = 604800 }) {
    if (this.status !== "connected" || !this.sock?.sendMessage) throw new Error("WhatsApp bridge not connected");
    if (!conversationId || !messageKey) throw new Error("Exact conversationId and messageKey are required");
    const jid = conversationId.includes("@") ? conversationId : `${conversationId}@s.whatsapp.net`;
    const key = typeof messageKey === "string" ? { remoteJid: jid, id: messageKey, fromMe: false } : messageKey;
    const res = await this.sock.sendMessage(jid, {
      pin: {
        type: pinned ? 1 : 2, // 1 = PIN, 2 = UNPIN
        key,
        time: duration
      }
    });
    return { success: true, status: "sent", providerMessageId: res?.key?.id || key.id };
  }

  async readMessages({ keys }) {
    if (this.status !== "connected" || !this.sock?.readMessages) throw new Error("WhatsApp bridge not connected");
    if (!Array.isArray(keys) || keys.length === 0) throw new Error("At least one exact message key is required");
    await this.sock.readMessages(keys);
    return { success: true, status: "server_acknowledged" };
  }

  /**
   * Keeps DATA as a file in the media folder and returns its path. The name is made of the hash of KEY (what the
   * file belongs to), so nothing a sender chose is part of it. The file is written new and takes the place of what
   * has the name: a link there is replaced, never followed.
   */
  async _keepMedia(prefix, key, ending, data) {
    const name = `${prefix}_${crypto.createHash("sha256").update(typeof key === "string" ? key : JSON.stringify(key)).digest("hex")}.${ending}`;
    const filePath = path.join(this.mediaDir, name);
    await writeAtomic(filePath, data, { mode: 0o600, preserveMode: false, rebuildable: true });
    return filePath;
  }

  /**
   * The library reports a delete made here back like one made on the phone. Here it is done already, and a new message
   * may have brought the chat back since. Once for each delete: the next one is the phone's.
   */
  _isOwnDelete(jid) {
    const own = this._ownDelete;
    if (!own || Date.now() > own.until || this.canonicalJid(jid) !== this.canonicalJid(own.jid)) return false;
    this._ownDelete = null;
    return true;
  }

  /** The copies kept here for resending go with the messages a person deleted for themselves, and so do their files. */
  async _forgetDeleted(jid, { deleteForMe, lastMessages }) {
    const jids = [...new Set([jid, this._pnToLid.get(jid), this._lidToPn.get(jid)].filter(Boolean))];
    const keys = this.providerStore?.forgetRawMessages(deleteForMe ? { jids, id: deleteForMe.key.id } : { jids, upTo: lastMessages?.lastMessageTimestamp || 0 }) || [];
    for (const key of keys) this._rawMessagesCache.delete(key.id);
    const upTo = ((lastMessages?.lastMessageTimestamp || 0) + 1) * 1000;
    for (const id of jids) {
      const cached = this._messagesCache.get(id);
      if (cached) this._messagesCache.set(id, cached.filter((m) => deleteForMe ? m.id !== deleteForMe.key.id : new Date(m.timestamp).getTime() >= upTo));
    }
    const names = new Set(keys.map((key) => crypto.createHash("sha256").update(JSON.stringify(this._mediaKey(key))).digest("hex")));
    for (const file of names.size ? await fs.promises.readdir(this.mediaDir) : []) {
      if (names.has(file.replace(/^(?:thumb|media)_|\..*$/gu, ""))) await fs.promises.rm(path.join(this.mediaDir, file), { force: true });
    }
  }

  /** What tells one message from every other: the account, its chat, its sender and the sender's id for it. */
  _mediaKey(key = {}) {
    return [this.accountId, key.remoteJid || "", key.fromMe ? "me" : key.participant || "", key.id || ""];
  }

  async downloadMessageMedia({ providerMessageId, conversationId, key }) {
    if (this.status !== "connected" || !this.sock) throw new Error("WhatsApp bridge not connected");
    const raw = this.providerStore?.getRawMessage(key || providerMessageId) || this._rawMessagesCache.get(providerMessageId);
    if (!raw) throw new Error("Message media is not available in the current WhatsApp cache");
    if (typeof this._downloadMediaMessage !== "function") throw new Error("WhatsApp media downloader is unavailable");

    let buffer;
    const downloadCtx = {
      reuploadRequest: async (msg) => {
        return this.sock.updateMediaMessage(msg);
      },
      logger: {
        info: () => {},
        debug: () => {},
        warn: () => {},
        error: () => {}
      }
    };

    try {
      buffer = await this._downloadMediaMessage(raw, "buffer", {}, downloadCtx);
    } catch (err) {
      const statusCode = err?.output?.statusCode ?? err?.status;
      // HTTP 410 = Media expired on CDN -> request reupload from primary device
      if (statusCode === 410 && typeof this.sock?.updateMediaMessage === "function") {
        try {
          const updatedRaw = await this.sock.updateMediaMessage(raw);
          if (updatedRaw) {
            this.providerStore?.saveRawMessage(updatedRaw);
            buffer = await this._downloadMediaMessage(updatedRaw, "buffer", {}, downloadCtx);
          }
        } catch (reuploadErr) {
          throw new Error(`Media reupload failed: ${reuploadErr.message}`);
        }
      } else {
        throw err;
      }
    }

    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error("WhatsApp returned empty media");
    const normalized = this.normalizeMessageContent(raw.message) || raw.message || {};
    const media = normalized.imageMessage || normalized.videoMessage || normalized.audioMessage || normalized.documentMessage || normalized.stickerMessage || {};
    const mimeType = media.mimetype || "application/octet-stream";
    const filePath = await this._keepMedia("media", this._mediaKey(raw.key || { id: providerMessageId }), mediaEnding(mimeType), buffer);
    return { filePath, mimeType, fileName: media.fileName || path.basename(filePath), size: buffer.length };
  }

  async requestOlderHistory({ conversationId, providerMessageId, oldestTimestampSecs, limit = 50 }) {
    if (this.status !== "connected" || !this.sock?.fetchMessageHistory) return { requested: false };
    const jid = conversationId?.includes("@") ? conversationId : (conversationId ? `${conversationId}@s.whatsapp.net` : null);
    
    let key = null;
    let ts = oldestTimestampSecs;

    if (jid) {
      const anchor = this.providerStore?.getOldestAnchor(jid);
      if (anchor?.isExhausted) return { requested: false, exhausted: true };
      if (anchor?.key) {
        key = anchor.key;
        ts = ts || anchor.oldestTimestamp;
      }
    }

    if (!key && providerMessageId) {
      const raw = this.providerStore?.getRawMessage(providerMessageId) || this._rawMessagesCache.get(providerMessageId);
      if (raw?.key) {
        key = raw.key;
        ts = ts || Number(raw.messageTimestamp);
      }
    }

    if (!key) return { requested: false, error: "No anchor key found" };

    try {
      await this.sock.fetchMessageHistory(limit, key, ts);
      return { requested: true, oldestTimestamp: ts };
    } catch (err) {
      return { requested: false, error: err.message };
    }
  }

  async sendPresence({ conversationId, presence }) {
    if (this.sock?.sendPresenceUpdate) {
      const jid = conversationId.includes("@") ? conversationId : `${conversationId}@s.whatsapp.net`;
      const p = presence === "recording" ? "recording" : (presence === "composing" || presence === true ? "composing" : "paused");
      try {
        await this.sock.sendPresenceUpdate(p, jid);
      } catch {}
    }
    return { success: true };
  }

  async chatModify({ conversationId, mod }) {
    if (this.status !== "connected" || !this.sock?.chatModify) throw new Error("WhatsApp bridge not connected");
    if (!conversationId || !mod || typeof mod !== "object") throw new Error("conversationId and mod are required");
    {
      const jid = conversationId.includes("@") ? conversationId : `${conversationId}@s.whatsapp.net`;
      if (mod.delete) this._ownDelete = { jid, until: Date.now() + 10_000 };
      // They are deleted on this computer already, so the copies go whatever WhatsApp answers.
      try { await this.sock.chatModify(mod, jid); }
      catch (error) { if (mod.delete) this._ownDelete = null; throw error; }
      finally { if (mod.clear || mod.delete || mod.deleteForMe) await this._forgetDeleted(jid, mod).catch((err) => log.warn("Copies of deleted messages were not removed", { error: err?.message })); }
    }
    return { success: true, status: "server_acknowledged" };
  }

  async updateBlockStatus({ jid, action }) {
    if (this.status !== "connected" || !this.sock?.updateBlockStatus) throw new Error("WhatsApp bridge not connected");
    if (!jid || !["block", "unblock"].includes(action)) throw new Error("jid and a valid block action are required");
    await this.sock.updateBlockStatus(jid, action);
    if (action === "block") this._blocklist.add(jid);
    else this._blocklist.delete(jid);
    return { success: true, status: "server_acknowledged" };
  }

  async createGroup({ subject, participants }) {
    if (this.sock?.groupCreate) {
      const cleanParticipants = (participants || []).map(p => p.includes("@") ? p : `${p}@s.whatsapp.net`);
      const res = await this.sock.groupCreate(subject, cleanParticipants);
      return res;
    }
    return { id: `wa_group_${Date.now()}@g.us`, subject };
  }

  async groupParticipantsUpdate({ jid, participants, action }) {
    if (this.status !== "connected" || !this.sock?.groupParticipantsUpdate) throw new Error("WhatsApp bridge not connected");
    const cleanParticipants = (participants || []).map(p => p.includes("@") ? p : `${p}@s.whatsapp.net`);
    const answer = await this.sock.groupParticipantsUpdate(jid, cleanParticipants, action);
    if (!Array.isArray(answer)) return answer;
    // WhatsApp can name a person by another address than the one asked with: `also` holds the others known here.
    return answer.map(r => {
      const id = this.stripDevice(r?.jid || ""), phone = r?.content?.attrs?.phone_number;
      return { jid: r?.jid || null, status: String(r?.status ?? ""), also: [this._lidToPn.get(id), this._pnToLid.get(id), phone && this.stripDevice(phone)].filter(Boolean) };
    });
  }

  /** Who is in a group, asked of WhatsApp now. Its refusal is the error (_getGroupMetadata hides it). */
  async groupMembers({ jid }) {
    if (this.status !== "connected" || !this.sock?.groupMetadata) throw new Error("WhatsApp bridge not connected");
    const group = await this.sock.groupMetadata(jid);
    const own = new Set([this.sock.user?.id, this.sock.user?.lid].filter(Boolean).map(id => this.stripDevice(id)));
    const members = (group.participants || []).map(p => {
      const ids = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(id => this.stripDevice(id));
      const phoneJid = ids.find(id => id.endsWith("@s.whatsapp.net")) || ids.map(id => this._lidToPn.get(id)).find(Boolean) || null;
      const known = [phoneJid, ...ids].map(id => this._contactsStore.get(id)).find(Boolean);
      return {
        id: p.id, phone: phoneJid ? `+${this.stripDevice(phoneJid).split("@")[0]}` : null,
        name: known?.name || known?.notify || known?.verifiedName || null,
        admin: p.admin === "admin" || p.admin === "superadmin", isSelf: ids.some(id => own.has(id))
      };
    });
    return { id: group.id, subject: group.subject || null, members };
  }

  async groupLeave({ jid }) {
    if (this.status !== "connected" || !this.sock?.groupLeave) throw new Error("WhatsApp bridge not connected");
    await this.sock.groupLeave(jid);
    return { success: true };
  }

  async groupUpdateSubject({ jid, subject }) {
    if (this.sock?.groupUpdateSubject) {
      return await this.sock.groupUpdateSubject(jid, subject);
    }
    return { success: true };
  }

  async groupUpdateDescription({ jid, description }) {
    if (this.sock?.groupUpdateDescription) {
      return await this.sock.groupUpdateDescription(jid, description);
    }
    return { success: true };
  }

  async groupInviteCode({ jid }) {
    if (this.sock?.groupInviteCode) {
      const code = await this.sock.groupInviteCode(jid);
      return { code, url: `https://chat.whatsapp.com/${code}` };
    }
    return { code: null, url: null };
  }

  // One-off recovery: replay everything already durably captured in
  // providerStore.raw_envelopes back through the (now-fixed) normalizer.
  // Safe/idempotent -- ingestRawChat dedupes on provider_message_id.
  async replayRawHistory() {
    if (!this.providerStore || typeof this._processIncomingMessage !== "function") {
      return { replayed: 0, error: "not connected" };
    }
    const total = this.providerStore.countRawMessages();
    let offset = 0;
    let replayed = 0;
    const pageSize = 300;
    while (offset < total) {
      const page = this.providerStore.getRawMessagesPage({ offset, limit: pageSize });
      if (page.length === 0) break;
      for (const msg of page) {
        try {
          await this._processIncomingMessage(msg, { eagerMedia: false, isHistory: true });
          replayed++;
        } catch (err) {
          diag("replayRawHistory.error", { msg: String(err?.message || err) });
        }
      }
      offset += page.length;
    }
    diag("replayRawHistory.done", { total, replayed });
    return { replayed, total };
  }

  async getMessages({ conversationId, limit = 50, beforeTimestamp = null }) {
    const raw = conversationId.includes("@") ? conversationId : `${conversationId}@s.whatsapp.net`;
    const jid = this.canonicalJid(raw);
    let cached = this._messagesCache?.get(jid) || this._messagesCache?.get(raw) || [];
    if (beforeTimestamp) {
      const beforeMs = new Date(beforeTimestamp).getTime();
      cached = cached.filter(message => new Date(message.timestamp).getTime() < beforeMs);
    }
    return cached.slice(-Math.min(Number(limit) || 50, 500));
  }

  async requestFullResync() {
    diag("requestFullResync.invoked", { at: new Date().toISOString(), historyState: this.historySync?.state, stack: new Error().stack?.split("\n").slice(1, 4).join(" | ") });
    this._diagStartReason = "requestFullResync";
    if (!this.authState?.creds || !this.saveCreds) throw new Error("WhatsApp authentication state is not loaded");
    if (this.status !== "connected" || !this.user) throw new Error("WhatsApp account is not connected");
    this._messagesCache.clear();
    this._rawMessagesCache.clear();
    this._contactsStore.clear();
    this._chatsStore.clear();
    this.historySync = { state: "syncing", phases: {}, statusPhases: {}, lastEventAt: null };
    this.authState.creds.accountSyncCounter = 0;
    this.authState.creds.lastAccountSyncTimestamp = 0;
    this.authState.creds.processedHistoryMessages = [];
    await this.saveCreds();
    try { this.sock?.end?.(); } catch {}
    this.sock = null;
    this.status = "disconnected";
    await this._startBaileysSession();
    // If WhatsApp doesn't actually re-send a history notification (common on
    // an already-settled companion), don't leave the account pinned in
    // "syncing" forever -- callers like resyncSourceFromStart wait on it.
    clearTimeout(this._resyncWatchdog);
    this._resyncWatchdog = setTimeout(() => {
      if (this.historySync.state === "syncing" && !this.historySync.lastEventAt) {
        this.historySync.state = "idle";
        diag("requestFullResync.noHistoryReceived", { at: new Date().toISOString() });
        this.emit("history-sync-status", { syncType: "none", status: "no_history", state: "idle" });
      }
    }, 25000);
    this._resyncWatchdog?.unref?.();
    return { accepted: true, paired: true, status: this.status };
  }

  async _startBaileysSession() {
    if (this._isStarting) return;
    if (this.sock && this.status === "connected") return;

    this._wantConnected = true;
    diag("socket.start", { at: new Date().toISOString(), reason: this._diagStartReason || "initial", historyState: this.historySync?.state });
    this._diagStartReason = null;
    this._isStarting = true;
    try {
      if (this.sock) {
        try { this.sock.end?.(); } catch {}
        this.sock = null;
      }

      const {
        makeWASocket,
        useMultiFileAuthState,
        makeCacheableSignalKeyStore,
        fetchLatestBaileysVersion,
        DisconnectReason,
        downloadMediaMessage,
        Browsers
      } = this.baileysModule;
      this._downloadMediaMessage = downloadMediaMessage;
      const { state, saveCreds } = await useMultiFileAuthState(this.stateDir);
      this.authState = state;
      this.saveCreds = saveCreds;

      const silentLogger = {
        level: "silent",
        trace: () => {},
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        fatal: () => {},
        child: () => silentLogger
      };

      // FAQ (baileys.wiki): "Avoid calling fetchLatestWaWebVersion on every
      // connect, newer versions may be incompatible." The 428 "Precondition
      // Required" seen on Desktop tuples is consistent with a fetched WA-web
      // version being rejected for the Desktop platformType. When testing a
      // desktop identity (or APPMAGE_WA_PIN_VERSION=1) use Baileys' bundled
      // pinned version instead.
      const pinVersion = WA_IDENTITY.startsWith("desktop") || process.env.APPMAGE_WA_PIN_VERSION === "1";
      const versionInfo = pinVersion ? null : await fetchLatestBaileysVersion().catch(() => null);
      diag("version.resolve", { pinVersion, fetched: versionInfo?.version || null });
      const auth = makeCacheableSignalKeyStore
        ? { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, silentLogger) }
        : state;

      // A/B identity: "web" = the current shipped tuple; "desktop" = the
      // rc14-supported desktop-companion identity (Browsers.macOS("Desktop")
      // -> ["Mac OS","Desktop","14.4.1"] -> platformType DESKTOP,
      // webSubPlatform DARWIN). See lib/Utils/validate-connection.js getWebInfo.
      const identityTuple = WA_IDENTITY === "desktop"
        ? (Browsers?.macOS?.("Desktop") || ["Mac OS", "Desktop", "14.4.1"])
        : WA_IDENTITY === "desktop-win"
          ? (Browsers?.windows?.("Desktop") || ["Windows", "Desktop", "10.0.22631"])
          : ["AppMageOS", "Chrome", "22.04.4"];
      const acceptFullHistory = WA_IDENTITY === "desktop" || WA_IDENTITY === "desktop-win";
      diag("socket.config", { identity: WA_IDENTITY, tuple: identityTuple, acceptFullHistory, syncFullHistory: true });

      const socket = makeWASocket({
        auth,
        ...(versionInfo?.version ? { version: versionInfo.version } : {}),
        printQRInTerminal: false,
        logger: silentLogger,
        ...(acceptFullHistory ? { shouldSyncHistoryMessage: () => true } : {}),
        // WhatsApp currently rejects Baileys WIN32/DARWIN desktop pairing
        // before QR with status 428. Browsers.ubuntu("Chrome") avoided that
        // (proven live) but its first tuple element is a literal display
        // name WhatsApp shows the user as the linked device's name --
        // "Ubuntu" was never meant to be user-facing, just a safe platform
        // label. Baileys' `browser` param is genuinely a free [name, browser,
        // version] tuple (see Browsers.ubuntu's own implementation:
        // `browser => ['Ubuntu', browser, '22.04.4']`), so swapping only the
        // first element to a real product name is safe: it keeps the exact
        // same "Chrome" browser-engine identity that avoided the 428
        // rejection, only the human-readable label changes.
        browser: identityTuple,
        syncFullHistory: true,
        generateHighQualityLinkPreview: true,
        markOnlineOnConnect: true
      });
      this.sock = socket;

      // DEEP CAPTURE (APPMAGE_WA_DIAG=2): every decoded stanza from WhatsApp,
      // the rawest meaningful layer -- notifications, receipts, iq, presence,
      // acks, calls, the server_sync pointers that precede history downloads.
      if (WA_DIAG_DEEP && socket.ws?.on) {
        try {
          await fs.promises.writeFile(WA_DEEP_FILE, JSON.stringify({ t: new Date().toISOString(), kind: "capture.start", data: { identity: WA_IDENTITY, account: this.accountId } }) + "\n");
        } catch {}
        socket.ws.on("frame", (frame) => {
          if (this.sock !== socket) return;
          if (frame instanceof Uint8Array) { deepDump("ws.frame.handshake", { bytes: frame.length }); return; }
          deepDump("ws.frame", { tag: frame?.tag, attrs: frame?.attrs, content: frame?.content });
        });
      }

      socket.ev.on("creds.update", saveCreds);

      socket.ev.on("connection.update", async (update) => {
        // A superseded socket may emit its final close after a reset/restart.
        // Never let that stale event overwrite or reconnect the active socket.
        if (this.sock !== socket) return;
        deepDump("connection.update", update);
        const { connection, lastDisconnect, qr } = update;

        if (WA_DIAG && (connection || lastDisconnect || qr)) {
          diag("connection.update", {
            at: new Date().toISOString(),
            connection: connection || null,
            hasQr: Boolean(qr),
            statusCode: lastDisconnect?.error?.output?.statusCode ?? null,
            errMsg: lastDisconnect?.error?.message ? String(lastDisconnect.error.message).slice(0, 200) : null,
            errData: (() => { try { return JSON.stringify(lastDisconnect?.error?.output?.payload || lastDisconnect?.error?.data || null).slice(0, 300); } catch { return null; } })(),
            identity: WA_IDENTITY
          });
        }

        if (connection === "connecting") {
          this.status = "connecting";
          this.connectionDiagnostic = { state: "connecting", at: new Date().toISOString() };
          this.emit("connection-state", { status: this.status });
        }

        if (qr) {
          this.qrCode = qr;
          this.qrDataUrl = await this._generateQrDataUrl(qr);
          await this._noteNewLink();
          this.status = "qr_ready";
          this.emit("qr-update", { qrCode: this.qrCode, qrDataUrl: this.qrDataUrl });
          this.emit("connection-state", { status: this.status, qrCode: this.qrCode, qrDataUrl: this.qrDataUrl });
        }

        if (connection === "close") {
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          this.connectionDiagnostic = {
            state: "close",
            statusCode: statusCode ?? null,
            message: lastDisconnect?.error?.message || null,
            at: new Date().toISOString()
          };
          const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
          
          if (statusCode === DisconnectReason.loggedOut) {
            this.status = "logged_out";
            this.user = null;
            this.qrCode = null;
            this.qrDataUrl = null;
            this.emit("connection-state", { status: this.status });
          } else {
            this.status = "disconnected";
            this.emit("connection-state", { status: this.status });
            if (shouldReconnect) this._scheduleReconnect();
          }
        } else if (connection === "open") {
          this._reconnectAttempt = 0;
          this.status = "connected";
          this.connectionDiagnostic = { state: "open", at: new Date().toISOString() };
          this.qrCode = null;
          this.qrDataUrl = null;
          this.user = {
            id: socket.user?.id || "connected_user",
            name: socket.user?.name || "WhatsApp User",
            phone: (socket.user?.id || "").split(":")[0].split("@")[0]
          };
          this.emit("connection-state", { status: this.status, user: this.user, newLink: this.newLink });

          // Fetch blocklist on connect
          if (typeof this.sock.fetchBlocklist === "function") {
            try {
              const bl = await this.sock.fetchBlocklist();
              this._blocklist = new Set(bl || []);
              this.emit("blocklist-updated", { blocklist: Array.from(this._blocklist) });
            } catch {}
          }
          this._fetchGroups?.().catch(() => {});
          if (WA_DIAG_DEEP && !this._deepProbesRan) {
            this._deepProbesRan = true;
            setTimeout(() => this._runDeepProbes().catch(e => deepDump("probes.error", { error: String(e) })), 45000);
          }
        }
      });

      // Load Contacts & Chats caches
      this._contactsStore = new Map();
      this.contactsCacheFile = path.join(this.stateDir, "contacts_cache.json");
      try {
        if (await fs.promises.access(this.contactsCacheFile).then(() => true).catch(() => false)) {
          const raw = JSON.parse(await fs.promises.readFile(this.contactsCacheFile, "utf-8"));
          if (Array.isArray(raw)) {
            for (const c of raw) {
              if (c.id) this._contactsStore.set(c.id, c);
            }
          }
        }
      } catch {}

      this._chatsStore = new Map();
      this.chatsCacheFile = path.join(this.stateDir, "chats_cache.json");
      try {
        if (await fs.promises.access(this.chatsCacheFile).then(() => true).catch(() => false)) {
          const raw = JSON.parse(await fs.promises.readFile(this.chatsCacheFile, "utf-8"));
          if (Array.isArray(raw)) {
            for (const c of raw) {
              if (c.id) this._chatsStore.set(c.id, c);
            }
          }
        }
      } catch {}

      this._messagesCache = new Map();
      // Canonical message history is persisted by Unified Chat SQLite. The
      // bridge deliberately keeps only an in-process recovery window; writing
      // multi-thousand-message JSON snapshots caused reconnect CPU spikes.

      let saveTimer = null;
      const persistContacts = () => {
        if (saveTimer) return;
        saveTimer = setTimeout(() => {
          saveTimer = null;
          try {
            fs.promises.writeFile(this.contactsCacheFile, JSON.stringify(Array.from(this._contactsStore.values())), { encoding: "utf-8", mode: 0o600 }).catch(() => {});
          } catch {}
          this.emit("contacts-updated", { count: this._contactsStore.size });
        }, 5000);
      };

      let saveChatsTimer = null;
      const persistChats = () => {
        if (saveChatsTimer) return;
        saveChatsTimer = setTimeout(() => {
          saveChatsTimer = null;
          try {
            fs.promises.writeFile(this.chatsCacheFile, JSON.stringify(Array.from(this._chatsStore.values())), { encoding: "utf-8", mode: 0o600 }).catch(() => {});
          } catch {}
          this.emit("chats-updated", { count: this._chatsStore.size });
        }, 3000);
      };

      const persistMessages = () => {};

      const addOrUpdateContact = (c) => {
        if (!c || !c.id) return;
        const jid = c.id;
        if (jid.includes("@broadcast") || jid.includes("@newsletter")) return;
        if (jid.includes("@g.us")) {
          addOrUpdateChat({ id: jid, name: c.name || c.subject });
          return;
        }
        if (jid.endsWith("@lid") && !c.name && !c.notify && !c.verifiedName) return;

        const explicitPn = c.phoneNumber || c.pn || c.pnJid || this._lidToPn.get(jid) || null;
        const phoneJid = explicitPn || (!jid.endsWith("@lid") && jid.endsWith("@s.whatsapp.net") ? jid : null);
        const phoneDigits = phoneJid ? phoneJid.split("@")[0].split(":")[0].replace(/[^0-9]/g, "") : "";
        const phone = phoneDigits ? `+${phoneDigits}` : null;
        const existing = this._contactsStore.get(jid) || {};
        const candidateName = cleanName(c.name) || cleanName(c.notify) || cleanName(c.verifiedName);
        const name = candidateName || (existing.name && existing.name !== existing.phone ? existing.name : null) || phone || "WhatsApp Contact";
        
        const imageChanged = c.imgUrl === "changed";
        const imageRemoved = c.imgUrl === "removed";
        const suppliedImage = c.imgUrl && !imageChanged && !imageRemoved ? c.imgUrl : null;
        const photoUrl = imageRemoved ? null : (suppliedImage?.startsWith("/") ? suppliedImage : (existing.photoUrl || null));
        const record = {
          id: jid,
          name,
          notify: c.notify || existing.notify || null,
          phone,
          phoneJid,
          verifiedName: cleanName(c.verifiedName) || candidateName || existing.verifiedName || null,
          lid: jid.endsWith("@lid") ? jid : (this._pnToLid.get(phoneJid) || existing.lid || null),
          photoUrl,
          photoCheckedAt: existing.photoCheckedAt,
          photoConfirmedNoPhoto: existing.photoConfirmedNoPhoto
        };
        this._contactsStore.set(jid, record);
        // Mirror an @lid contact's learned name onto its PN key (and vice
        // versa) so processIncomingMessage's canonical-JID lookup always
        // finds the best name regardless of which identity form arrived.
        if (jid.endsWith("@lid") && phoneJid && phoneJid !== jid) {
          const pnExisting = this._contactsStore.get(phoneJid) || {};
          this._contactsStore.set(phoneJid, {
            ...pnExisting,
            id: phoneJid,
            name: pnExisting.name && !pnExisting.name.startsWith("+") ? pnExisting.name : name,
            notify: pnExisting.notify || record.notify,
            verifiedName: pnExisting.verifiedName || record.verifiedName,
            phone: pnExisting.phone || phone,
            phoneJid,
            lid: jid,
            photoUrl: pnExisting.photoUrl || photoUrl
          });
        }
        persistContacts();

        // contacts.upsert / contacts.update land during the app-state phase,
        // AFTER history messages have already been ingested and conversations
        // created with a phone-number placeholder title. When a real name
        // finally arrives here, re-emit the affected conversation so the
        // session-server can re-title it (fixes "Merlyne showed as a number
        // then updated", and every saved contact whose name arrived late).
        if (candidateName) {
          for (const chatJid of [jid, phoneJid, record.lid]) {
            if (chatJid && this._chatsStore.has(this.canonicalJid(chatJid))) {
              addOrUpdateChat({ id: chatJid, name: candidateName });
            }
          }
        }

        // Profile pictures are fetched by the rate-limited trickle worker.
        // Starting one request per history contact can create thousands of
        // concurrent privacy-token queries and freeze the desktop session.
      };

      this.sock.ev.on("lid-mapping.update", ({ lid, pn }) => {
        if (!lid || !pn) return;
        this._recordJidMapping(lid, pn);
        const existing = this._contactsStore.get(lid);
        addOrUpdateContact({ ...(existing || {}), id: lid, pnJid: pn });
        this.emit("identity-mapping-updated", { lid: this.stripDevice(lid), pn: this.stripDevice(pn) });
      });

      const addOrUpdateChat = (c) => {
        if (!c || !c.id || c.id.includes("@broadcast") || c.id.includes("@newsletter")) return;
        if (c.id.endsWith("@lid") && c.pnJid) this._recordJidMapping(c.id, c.pnJid);
        // Always key chats by the canonical (PN, device-stripped) JID so
        // history (PN) and realtime (@lid) collapse to one conversation.
        const rawId = c.id;
        const jid = this.canonicalJid(rawId);
        const isGroup = jid.includes("@g.us");
        const existing = this._chatsStore.get(jid) || {};

        let contact = this._contactsStore.get(jid);
        if (!contact && rawId.endsWith("@lid")) {
          const pnJid = this._lidToPn.get(this.stripDevice(rawId));
          if (pnJid) contact = this._contactsStore.get(pnJid);
        }
        if (!contact && !jid.endsWith("@lid")) {
          const phone = jid.split("@")[0].split(":")[0];
          const cleanPhone = phone.startsWith("+") ? phone : `+${phone}`;
          for (const cont of this._contactsStore.values()) {
            if (cont.phone === cleanPhone || cont.id?.startsWith(phone)) {
              contact = cont;
              break;
            }
          }
        }

        const candidateName = cleanName(c.name) || cleanName(c.subject) || cleanName(c.pushName)
          || cleanName(contact?.name) || cleanName(contact?.notify) || cleanName(contact?.verifiedName)
          || (existing.name && !existing.name.startsWith("+") ? existing.name : null);
        const name = candidateName
          || (isGroup ? "WhatsApp Group" : (jid.endsWith("@lid") ? "WhatsApp Business Account" : `+${jid.split("@")[0].split(":")[0]}`));
        const unreadCount = c.unreadCount !== undefined ? c.unreadCount : (existing.unreadCount || 0);
        const timestamp = c.conversationTimestamp
          ? new Date(Number(c.conversationTimestamp) * 1000).toISOString()
          : (existing.timestamp || null);
        const suppliedImage = c.imgUrl && !["changed", "removed"].includes(c.imgUrl) ? c.imgUrl : null;
        const photoUrl = c.imgUrl === "removed" ? null : (suppliedImage?.startsWith("/") ? suppliedImage : (contact?.photoUrl || existing.photoUrl || null));

        const isPinned = c.pinned !== undefined ? (typeof c.pinned === "number" ? c.pinned > 0 : Boolean(c.pinned)) : Boolean(existing.isPinned);
        const pinnedRank = typeof c.pinned === "number" ? c.pinned : (c.pinned ? Date.now() : (existing.pinnedRank || 0));

        const chatObj = {
          id: jid,
          providerConversationIdAlt: rawId !== jid ? rawId : (existing.providerConversationIdAlt || null),
          name,
          // Separated name sources for the session-server precedence resolver.
          waContactName: (contact?.name && !String(contact.name).startsWith("+")) ? contact.name : null,
          pushName: c.pushName || existing.pushName || null,
          groupSubject: isGroup ? (c.subject || c.name || existing.groupSubject || null) : null,
          verifiedBizName: cleanName(contact?.verifiedName) || cleanName(c.verifiedName) || existing.verifiedBizName || null,
          isGroup,
          unreadCount,
          timestamp,
          isArchived: c.archived !== undefined ? Boolean(c.archived) : Boolean(existing.isArchived),
          isPinned,
          pinnedRank,
          isMuted: c.muteEndTime !== undefined ? Boolean(Number(c.muteEndTime)) : Boolean(existing.isMuted),
          muteUntil: c.muteEndTime !== undefined ? Number(c.muteEndTime) || null : existing.muteUntil || null,
          isBlocked: this._blocklist.has(jid) || this._blocklist.has(this._lidToPn.get(jid)) || this._blocklist.has(this._pnToLid.get(jid)),
          photoUrl
        };

        this._chatsStore.set(jid, chatObj);
        this.emit("chat-received", chatObj);
        persistChats();

        // Profile pictures are fetched by the rate-limited trickle worker.
      };

      this._fetchGroups = async () => {
        if (!this.sock || typeof this.sock.groupFetchAllParticipating !== "function") return;
        try {
          const groups = await this.sock.groupFetchAllParticipating();
          for (const [gid, group] of Object.entries(groups || {})) {
            addOrUpdateChat({
              id: gid,
              name: group.subject || group.name || "WhatsApp Group",
              conversationTimestamp: group.creation ? Number(group.creation) : undefined
            });
          }
        } catch (err) {
          log.warn("groupFetchAllParticipating error:", err.message);
        }
      };

      // Helper to process and extract multi-part media and text from any WAMessage
      const processIncomingMessage = async (msg, { eagerMedia = true, isHistory = false } = {}) => {
        if (!msg || !msg.key?.remoteJid) return;
        const rawJid = msg.key.remoteJid;
        if (rawJid.includes("@broadcast") || rawJid.includes("@newsletter")) return;

        // If this message carries its own alt-JID mapping, learn it first so
        // canonicalization below is correct even before lid-mapping.update.
        if (msg.key.remoteJidAlt && rawJid.endsWith("@lid")) this._recordJidMapping(rawJid, msg.key.remoteJidAlt);
        if (msg.key.participantAlt && msg.key.participant?.endsWith?.("@lid")) this._recordJidMapping(msg.key.participant, msg.key.participantAlt);

        // Canonical conversation JID (see canonicalJid): @lid -> PN when known.
        const jid = this.canonicalJid(rawJid);
        const isGroupJid = jid.includes("@g.us");
        const canonicalParticipant = msg.key.participant ? this.canonicalJid(msg.key.participant) : null;

        // Save raw protobuf message to local SQLite protocol store
        this.providerStore?.saveRawMessage(msg);

        const verifiedName = cleanName(msg.verifiedBizName) || cleanName(msg.pushName) || null;
        addOrUpdateContact({ id: jid, name: verifiedName, verifiedName: cleanName(msg.verifiedBizName) || undefined });
        // Only something a person would see in the chat makes or moves a chat. WhatsApp writes system notices
        // (E2E_ENCRYPTED, the Business coexistence/privacy notices) for every contact when a device links: each
        // one made an empty chat named after a contact (live 2026-12-09: 63 of them, the real chat list had 2).
        if (this.isChatActivity(msg)) addOrUpdateChat({ id: jid, name: verifiedName, conversationTimestamp: msg.messageTimestamp });
        // Freshly-updated store record, plus a PN-side fallback for @lid.
        const contact = this._contactsStore.get(jid)
          || (rawJid.endsWith("@lid") ? this._contactsStore.get(this._lidToPn.get(this.stripDevice(rawJid))) : null)
          || null;

        // A delete or edit of another message, or a message that arrives already revoked (Chat usage.md,
        // Behaviour > Deletes and edits made elsewhere). Live REVOKE/MESSAGE_EDIT protocol messages also reach
        // messages.update from Baileys, so only history replays and merged revoke stubs are mapped here.
        const changeEvents = this.protocolEvents(msg);
        if (changeEvents.length) {
          if (isHistory || !msg.message) for (const e of changeEvents) this.emit(e.event, e.data);
          return;
        }

        let m = this.normalizeMessageContent(msg.message);
        if (!m) {
          if (isHistory && !msg.messageStubType && msg.key?.id) {
            this._enqueuePlaceholderResend(msg.key);
          }
          return;
        }
        if (m.protocolMessage || m.reactionMessage || m.senderKeyDistributionMessage) return;

        let textContent = m.conversation || m.extendedTextMessage?.text || m.buttonsResponseMessage?.selectedDisplayText || m.listResponseMessage?.title || "";
        let mediaType = null;
        let fileName = null;
        let mimetype = null;
        let fileSize = null;
        let duration = null;
        let location = null;
        let contactCard = null;
        let isUnsupported = false;

        if (m.imageMessage) {
          mediaType = "image";
          textContent = textContent || m.imageMessage.caption || "";
          mimetype = m.imageMessage.mimetype || "image/jpeg";
          fileSize = m.imageMessage.fileLength ? Number(m.imageMessage.fileLength) : null;
        } else if (m.videoMessage) {
          mediaType = "video";
          textContent = textContent || m.videoMessage.caption || "";
          mimetype = m.videoMessage.mimetype || "video/mp4";
          duration = m.videoMessage.seconds ? Number(m.videoMessage.seconds) : null;
          fileSize = m.videoMessage.fileLength ? Number(m.videoMessage.fileLength) : null;
        } else if (m.audioMessage) {
          mediaType = m.audioMessage.ptt ? "voice" : "audio";
          mimetype = m.audioMessage.mimetype || "audio/ogg; codecs=opus";
          duration = m.audioMessage.seconds ? Number(m.audioMessage.seconds) : null;
          fileSize = m.audioMessage.fileLength ? Number(m.audioMessage.fileLength) : null;
        } else if (m.documentMessage) {
          mediaType = "document";
          textContent = textContent || m.documentMessage.caption || "";
          fileName = m.documentMessage.fileName || "document";
          mimetype = m.documentMessage.mimetype || "application/octet-stream";
          fileSize = m.documentMessage.fileLength ? Number(m.documentMessage.fileLength) : null;
        } else if (m.stickerMessage) {
          mediaType = "sticker";
          mimetype = m.stickerMessage.mimetype || "image/webp";
        } else if (m.locationMessage || m.liveLocationMessage) {
          const loc = m.locationMessage || m.liveLocationMessage;
          mediaType = "location";
          location = {
            latitude: loc.degreesLatitude,
            longitude: loc.degreesLongitude,
            name: loc.name || null,
            address: loc.address || null,
            isLive: Boolean(m.liveLocationMessage)
          };
          textContent = textContent || loc.name || loc.address || "Location";
        } else if (m.contactMessage) {
          mediaType = "contact";
          contactCard = {
            displayName: m.contactMessage.displayName,
            vcard: m.contactMessage.vcard
          };
          textContent = m.contactMessage.displayName || "Contact Card";
        } else if (m.contactsArrayMessage) {
          mediaType = "contact";
          contactCard = { displayName: m.contactsArrayMessage.displayName || "Contacts", contacts: m.contactsArrayMessage.contacts || [] };
          textContent = contactCard.displayName;
        } else if (m.pollCreationMessage || m.pollCreationMessageV2 || m.pollCreationMessageV3) {
          const poll = m.pollCreationMessage || m.pollCreationMessageV2 || m.pollCreationMessageV3;
          mediaType = "poll";
          textContent = poll.name || "Poll";
        } else if (!textContent) {
          const keys = Object.keys(m);
          if (keys.length > 0) {
            isUnsupported = true;
            textContent = "Unsupported WhatsApp message";
          } else {
            return;
          }
        }

        let mediaPath = null;
        let thumbnailPath = null;
        const embeddedThumbnail = m.imageMessage?.jpegThumbnail || m.videoMessage?.jpegThumbnail
          || m.documentMessage?.jpegThumbnail || m.stickerMessage?.pngThumbnail;
        // History: persist the inline thumbnail only (metadata-first). The
        // full media is fetched on demand (downloadMessageMedia).
        if (!eagerMedia && embeddedThumbnail) {
          try {
            thumbnailPath = await this._keepMedia("thumb", this._mediaKey(msg.key), "jpg", Buffer.from(embeddedThumbnail));
          } catch {}
        } else if (eagerMedia && mediaType && this._downloadMediaMessage && this.sock) {
          try {
            const downloadCtx = {
              reuploadRequest: async (msgPayload) => {
                return this.sock.updateMediaMessage(msgPayload);
              },
              logger: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} }
            };
            let buffer;
            try {
              buffer = await this._downloadMediaMessage(msg, "buffer", {}, downloadCtx);
            } catch (err) {
              const statusCode = err?.output?.statusCode ?? err?.status;
              if (statusCode === 410 && typeof this.sock?.updateMediaMessage === "function") {
                const updatedRaw = await this.sock.updateMediaMessage(msg);
                if (updatedRaw) {
                  this.providerStore?.saveRawMessage(updatedRaw);
                  buffer = await this._downloadMediaMessage(updatedRaw, "buffer", {}, downloadCtx);
                }
              }
            }
            if (buffer && Buffer.isBuffer(buffer)) {
              mediaPath = await this._keepMedia("media", this._mediaKey(msg.key), mediaEnding(mimetype), buffer);
            }
          } catch {}
        }

        // Sender identity: for a group message the sender is the participant;
        // for a direct message it's the conversation peer.
        const senderJidRaw = msg.key.fromMe
          ? (this.user?.id || "me")
          : (isGroupJid ? (msg.key.participant || rawJid) : rawJid);
        const senderJid = msg.key.fromMe ? (this.user?.id || "me") : this.canonicalJid(senderJidRaw);
        const senderContact = msg.key.fromMe ? null : (this._contactsStore.get(senderJid)
          || (senderJidRaw.endsWith?.("@lid") ? this._contactsStore.get(this._lidToPn.get(this.stripDevice(senderJidRaw))) : null));
        const senderPhone = (() => {
          const src = senderJid && senderJid.endsWith("@s.whatsapp.net") ? senderJid : (senderContact?.phoneJid || senderContact?.phone || null);
          if (!src) return null;
          const digits = String(src).split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
          return digits ? `+${digits}` : null;
        })();
        const ctx = m.extendedTextMessage?.contextInfo
          || m.imageMessage?.contextInfo || m.videoMessage?.contextInfo
          || m.documentMessage?.contextInfo || m.audioMessage?.contextInfo
          || m.stickerMessage?.contextInfo || null;

        const msgPayload = {
          id: msg.key.id,
          conversationId: jid,
          providerConversationIdAlt: rawJid !== jid ? rawJid : null,
          senderId: senderJid,
          senderName: msg.key.fromMe ? (this.user?.name || "Me")
            : (cleanName(senderContact?.name) || cleanName(senderContact?.notify) || cleanName(msg.pushName) || cleanName(msg.verifiedBizName) || cleanName(senderContact?.verifiedName) || null),
          senderPhone,
          // Distinct name sources for the session-server's precedence resolver.
          waContactName: cleanName(senderContact?.name) || null,
          waChatName: cleanName(this._chatsStore.get(jid)?.name) || null,
          verifiedBizName: cleanName(msg.verifiedBizName) || cleanName(contact?.verifiedName) || cleanName(senderContact?.verifiedName) || null,
          pushName: cleanName(msg.pushName) || null,
          isFromSelf: Boolean(msg.key.fromMe),
          text: textContent,
          mediaType,
          mediaPath,
          thumbnailPath,
          width: (m.imageMessage?.width || m.videoMessage?.width) ? Number(m.imageMessage?.width || m.videoMessage?.width) : null,
          height: (m.imageMessage?.height || m.videoMessage?.height) ? Number(m.imageMessage?.height || m.videoMessage?.height) : null,
          isPtt: Boolean(m.audioMessage?.ptt),
          waveform: m.audioMessage?.waveform ? Buffer.from(m.audioMessage.waveform).toString("base64") : null,
          fileName,
          mimetype,
          fileSize,
          duration,
          location,
          contactCard,
          isUnsupported,
          quotedMessageId: ctx?.stanzaId || null,
          quotedParticipant: ctx?.participant ? this.canonicalJid(ctx.participant) : null,
          timestamp: msg.messageTimestamp ? new Date(Number(msg.messageTimestamp) * 1000).toISOString() : new Date().toISOString(),
          status: msg.key.fromMe ? (msg.status === 4 ? "read" : (msg.status === 3 ? "delivered" : "sent")) : "delivered",
          isGroup: isGroupJid,
          isHistory
        };

        if (msg.key.id) {
          this._rawMessagesCache.set(msg.key.id, msg);
          if (this._rawMessagesCache.size > 10000) {
            this._rawMessagesCache.delete(this._rawMessagesCache.keys().next().value);
          }
        }

        if (!this._messagesCache.has(jid)) {
          this._messagesCache.set(jid, []);
        }
        const cacheList = this._messagesCache.get(jid);
        if (!cacheList.some(m => m.id === msgPayload.id)) {
          cacheList.push(msgPayload);
          if (cacheList.length > 5000) cacheList.shift();
          persistMessages();
        }

        if (WA_DIAG) {
          const ts = msg.messageTimestamp ? Number(msg.messageTimestamp) : 0;
          if (ts && (this._diagNewestNormalizedTs == null || ts > this._diagNewestNormalizedTs)) {
            this._diagNewestNormalizedTs = ts;
          }
          this._diagNormalizedCount = (this._diagNormalizedCount || 0) + 1;
          this._diagUnsupportedCount = (this._diagUnsupportedCount || 0) + (isUnsupported ? 1 : 0);
          if (this._diagNormalizedCount % 250 === 0) {
            diag("stage.compare", {
              normalizedCount: this._diagNormalizedCount,
              unsupportedCount: this._diagUnsupportedCount,
              newestRawTs: this._diagNewestRawTs || null,
              newestNormalizedTs: this._diagNewestNormalizedTs || null,
              rawVsNormalizedGapSec: (this._diagNewestRawTs && this._diagNewestNormalizedTs)
                ? this._diagNewestRawTs - this._diagNewestNormalizedTs : null,
              rawEnvelopesInStore: (() => { try { return this.providerStore?.db?.prepare("SELECT COUNT(*) c FROM raw_envelopes").get()?.c ?? null; } catch { return null; } })()
            });
          }
        }
        this.emit("message-received", msgPayload);
      };

      this._processIncomingMessage = processIncomingMessage;

      // CENTRALIZED BATCH EVENT PROCESSING VIA sock.ev.process
      this.sock.ev.process(async (events) => {
        // DEEP CAPTURE (APPMAGE_WA_DIAG=2): the entire event batch, exactly as
        // Baileys hands it to us -- every event name + full payload. Nothing
        // is filtered; only message bodies / crypto bytes are redacted.
        if (WA_DIAG_DEEP) {
          for (const evName of Object.keys(events)) {
            deepDump(`ev:${evName}`, events[evName]);
          }
        }
        // 1. Credentials update
        if (events["creds.update"]) {
          await saveCreds();
        }

        // 2. LID ↔ PN Identity Mappings
        if (events["lid-mapping.update"]) {
          const mapping = events["lid-mapping.update"];
          if (mapping?.lid && mapping?.pn) {
            this._recordJidMapping(mapping.lid, mapping.pn);
            const existing = this._contactsStore.get(mapping.lid);
            addOrUpdateContact({ ...(existing || {}), id: mapping.lid, pnJid: mapping.pn });
            this.emit("identity-mapping-updated", { lid: this.stripDevice(mapping.lid), pn: this.stripDevice(mapping.pn) });
          }
        }

        // 3. Contacts
        if (events["contacts.set"]) {
          const { contacts } = events["contacts.set"];
          if (Array.isArray(contacts)) contacts.forEach(addOrUpdateContact);
        }
        if (events["contacts.upsert"]) {
          const contacts = events["contacts.upsert"];
          if (Array.isArray(contacts)) contacts.forEach(addOrUpdateContact);
        }
        if (events["contacts.update"]) {
          const updates = events["contacts.update"];
          if (Array.isArray(updates)) {
            for (const u of updates) {
              addOrUpdateContact(u);
              // Event-driven avatar invalidation: only the specific JID whose
              // picture WhatsApp says changed gets re-fetched (spec §19).
              if (u.imgUrl && u.id) {
                this._invalidateAvatar(this.canonicalJid(u.id));
                this.emit("contact-picture-updated", { jid: this.canonicalJid(u.id), photoUrl: u.imgUrl });
              }
            }
          }
        }

        // 4. Chats
        if (events["chats.set"]) {
          const { chats } = events["chats.set"];
          if (Array.isArray(chats)) chats.forEach(addOrUpdateChat);
        }
        if (events["chats.upsert"]) {
          const chats = events["chats.upsert"];
          if (Array.isArray(chats)) chats.forEach(addOrUpdateChat);
        }
        if (events["chats.update"]) {
          const updates = events["chats.update"];
          if (Array.isArray(updates)) {
            for (const u of updates) {
              addOrUpdateChat(u);
              if (u.imgUrl && u.id) this._invalidateAvatar(this.canonicalJid(u.id));
            }
          }
        }
        if (events["chats.delete"]) {
          const deletedJids = events["chats.delete"];
          if (Array.isArray(deletedJids)) {
            for (const jid of deletedJids) {
              this._chatsStore.delete(jid);
              if (this._isOwnDelete(jid)) continue;
              this.emit("chat-deleted", { conversationId: jid });
            }
          }
        }

        // 5. Groups
        if (events["groups.upsert"]) {
          const groups = events["groups.upsert"];
          if (Array.isArray(groups)) {
            for (const g of groups) {
              this._groupMetadataCache.set(g.id, { metadata: g, cachedAt: Date.now() });
              addOrUpdateChat({ id: g.id, name: g.subject || g.name });
            }
          }
        }
        if (events["groups.update"]) {
          const updates = events["groups.update"];
          if (Array.isArray(updates)) {
            for (const u of updates) {
              if (u.id) {
                this._groupMetadataCache.delete(u.id);
                addOrUpdateChat({ id: u.id, name: u.subject || u.name });
              }
            }
          }
        }
        if (events["group-participants.update"]) {
          const { id, participants, action } = events["group-participants.update"];
          this._groupMetadataCache.delete(id);
          this.emit("group-participants-changed", { conversationId: id, participants, action });
        }

        // 6. Messaging History Sync
        if (events["messaging-history.set"]) {
          const { contacts, chats, messages, lidPnMappings, isLatest, progress, syncType, chunkOrder } = events["messaging-history.set"];
          if (WA_DIAG) {
            const topMsgs = Array.isArray(messages) ? messages : [];
            const embMsgs = [];
            for (const c of (Array.isArray(chats) ? chats : [])) {
              for (const hm of (c.messages || [])) if (hm?.message) embMsgs.push(hm);
            }
            const allMsgs = [...topMsgs, ...embMsgs.map(h => h)];
            const rawTs = tsRange(topMsgs.concat(embMsgs.map(h => h.message ? { messageTimestamp: h.message.messageTimestamp } : h)), m => m.messageTimestamp);
            const nullContent = topMsgs.filter(m => !m.message).length;
            const bizNames = topMsgs.filter(m => m.verifiedBizName).length
              + (Array.isArray(contacts) ? contacts.filter(c => c.verifiedName).length : 0);
            const nowSec = Math.floor(Date.now() / 1000);
            diag("history.set", {
              at: new Date().toISOString(),
              syncTypeNum: typeof syncType === "number" ? syncType : null,
              syncType: syncType?.toString?.() ?? String(syncType),
              progress: progress ?? null,
              isLatest: Boolean(isLatest),
              chunkOrder: chunkOrder ?? null,
              contacts: contacts?.length || 0,
              chats: chats?.length || 0,
              topMessages: topMsgs.length,
              embeddedChats: embMsgs.length ? new Set(embMsgs.map(() => 1)).size : 0,
              embeddedMessages: embMsgs.length,
              lidPnMappings: lidPnMappings?.length || 0,
              minMsgTs: rawTs.min,
              maxMsgTs: rawTs.max,
              maxMsgAgeDays: rawTs.max ? +((nowSec - rawTs.max) / 86400).toFixed(1) : null,
              minMsgAgeDays: rawTs.min ? +((nowSec - rawTs.min) / 86400).toFixed(1) : null,
              nullContentTopLevel: nullContent,
              verifiedBizNameCount: bizNames,
              chatDomains: jidDomainHistogram((chats || []).map(c => c.id)),
              msgDomains: jidDomainHistogram(topMsgs.map(m => m.key?.remoteJid))
            });
            if (rawTs.max && (this._diagNewestRawTs == null || rawTs.max > this._diagNewestRawTs)) {
              this._diagNewestRawTs = rawTs.max;
            }
          }
          for (const mapping of (lidPnMappings || [])) {
            if (!mapping?.lid || !mapping?.pn) continue;
            this._recordJidMapping(mapping.lid, mapping.pn);
            this.emit("identity-mapping-updated", { lid: this.stripDevice(mapping.lid), pn: this.stripDevice(mapping.pn) });
          }
          if (Array.isArray(contacts)) contacts.forEach(addOrUpdateContact);
          if (Array.isArray(chats)) chats.forEach(addOrUpdateChat);
          if (Array.isArray(messages)) {
            for (const msg of messages) {
              this.providerStore?.saveRawMessage(msg);
              await processIncomingMessage(msg, { eagerMedia: false, isHistory: true }).catch(err => diag("processIncomingMessage.error", { phase: "history.set.top", msg: String(err?.message || err), stack: err?.stack?.split("\n").slice(0,3).join(" | ") }));
            }
          }
          let embeddedChatsWithMessages = 0;
          let embeddedMessageCount = 0;
          if (Array.isArray(chats)) {
            for (const chat of chats) {
              if (!Array.isArray(chat.messages) || chat.messages.length === 0) continue;
              embeddedChatsWithMessages++;
              for (const historyMsg of chat.messages) {
                if (!historyMsg?.message) continue;
                embeddedMessageCount++;
                this.providerStore?.saveRawMessage(historyMsg.message);
                await processIncomingMessage(historyMsg.message, { eagerMedia: false, isHistory: true }).catch(err => diag("processIncomingMessage.error", { phase: "history.set.embedded", msg: String(err?.message || err), stack: err?.stack?.split("\n").slice(0,3).join(" | ") }));
              }
            }
          }
          // Per-phase progress. Only the message-bearing phases
          // (INITIAL_BOOTSTRAP=0, RECENT=3, FULL=2, ON_DEMAND=6) count toward
          // "sync complete" -- INITIAL_STATUS_V3=1 / PUSH_NAME=4 /
          // NON_BLOCKING_DATA=5 carrying isLatest is meaningless for messages.
          const stNum = typeof syncType === "number" ? syncType : Number(syncType);
          const MESSAGE_PHASES = new Set([0, 2, 3, 6]);
          const phaseKey = String(stNum);
          const phaseChunkComplete = isLatest === true || progress === 100;
          this.historySync = {
            ...this.historySync,
            phases: {
              ...this.historySync.phases,
              [phaseKey]: {
                ...(this.historySync.phases?.[phaseKey] || {}),
                lastChunkAt: new Date().toISOString(),
                lastChunkComplete: phaseChunkComplete,
                chunks: (this.historySync.phases?.[phaseKey]?.chunks || 0) + 1
              }
            },
            lastEventAt: new Date().toISOString()
          };
          // Complete only when every message phase we've actually observed
          // has reported a completed chunk AND messaging-history.status has
          // confirmed at least the bootstrap phase.
          const observedMsgPhases = Object.keys(this.historySync.phases)
            .filter(k => MESSAGE_PHASES.has(Number(k)));
          const statusPhases = this.historySync.statusPhases || {};
          const allObservedComplete = observedMsgPhases.length > 0
            && observedMsgPhases.every(k => this.historySync.phases[k]?.lastChunkComplete
              || statusPhases[k]?.status === "complete");
          const bootstrapConfirmed = statusPhases["0"]?.status === "complete"
            || this.historySync.phases["0"]?.lastChunkComplete;
          this.historySync.state = (allObservedComplete && bootstrapConfirmed) ? "complete" : "syncing";
          if (this.historySync.state === "complete") this._onHistorySettled();
          diag("history.completionDecision", {
            state: this.historySync.state,
            phaseKey, phaseChunkComplete,
            observedMsgPhases, bootstrapConfirmed,
            chunkOrder: chunkOrder ?? null
          });
          this.emit("history-sync-progress", {
            contactCount: contacts?.length || 0,
            chatCount: chats?.length || 0,
            messageCount: messages?.length || 0,
            embeddedChatsWithMessages,
            embeddedMessageCount,
            state: this.historySync.state,
            syncTypeNum: stNum,
            isLatest: Boolean(isLatest),
            progress: progress ?? null,
            syncType: syncType?.toString?.() || null,
            chunkOrder: chunkOrder ?? null
          });
        }

        if (events["messaging-history.status"]) {
          const { syncType, status, explicit } = events["messaging-history.status"];
          const stNum = typeof syncType === "number" ? syncType : Number(syncType);
          const phase = String(stNum);
          diag("history.status", { at: new Date().toISOString(), syncTypeNum: stNum, status, explicit: Boolean(explicit) });
          this.historySync.statusPhases = {
            ...(this.historySync.statusPhases || {}),
            [phase]: { status, explicit: Boolean(explicit), at: new Date().toISOString() }
          };
          this.historySync.lastEventAt = new Date().toISOString();
          // Recompute overall state with the new status info.
          const MESSAGE_PHASES = new Set([0, 2, 3, 6]);
          const observed = Object.keys(this.historySync.phases || {}).filter(k => MESSAGE_PHASES.has(Number(k)));
          const sp = this.historySync.statusPhases;
          const allDone = observed.length > 0 && observed.every(k =>
            this.historySync.phases[k]?.lastChunkComplete || sp[k]?.status === "complete");
          const bootstrapDone = sp["0"]?.status === "complete" || this.historySync.phases?.["0"]?.lastChunkComplete;
          if (status === "paused") this.historySync.state = "partial";
          else this.historySync.state = (allDone && bootstrapDone) ? "complete" : "syncing";
          if (this.historySync.state === "complete") this._onHistorySettled();
          this.emit("history-sync-status", { syncType: phase, syncTypeNum: stNum, status, explicit: Boolean(explicit), state: this.historySync.state });
        }

        // 7. Realtime Messages (Incoming & Outgoing)
        if (events["messages.upsert"]) {
          const { messages, type } = events["messages.upsert"];
          if (WA_DIAG && Array.isArray(messages)) {
            const r = tsRange(messages, m => m.messageTimestamp);
            diag("messages.upsert", {
              at: new Date().toISOString(), type: type || null, count: messages.length,
              minTs: r.min, maxTs: r.max,
              nullContent: messages.filter(m => !m.message).length,
              verifiedBizName: messages.filter(m => m.verifiedBizName).length,
              domains: jidDomainHistogram(messages.map(m => m.key?.remoteJid))
            });
            if (r.max && (this._diagNewestRawTs == null || r.max > this._diagNewestRawTs)) this._diagNewestRawTs = r.max;
          }
          if (Array.isArray(messages)) {
            for (const msg of messages) {
              this.providerStore?.saveRawMessage(msg);
              await processIncomingMessage(msg).catch(err => diag("processIncomingMessage.error", { phase: "messages.upsert", msg: String(err?.message || err), stack: err?.stack?.split("\n").slice(0,3).join(" | ") }));
            }
          }
        }

        // 8. Message Updates (read receipts, delivery status, edits, delete for everyone)
        if (events["messages.update"]) {
          const updates = events["messages.update"];
          if (Array.isArray(updates)) {
            for (const entry of updates) {
              for (const e of this.messageUpdateEvents(entry)) this.emit(e.event, e.data);
            }
          }
        }

        // 9. Media Re-upload / Media Update Event
        if (events["messages.media-update"]) {
          const updates = events["messages.media-update"];
          if (Array.isArray(updates)) {
            for (const item of updates) {
              if (item.key?.id && item.media) {
                const raw = this.providerStore?.getRawMessage(item.key);
                if (raw?.message) {
                  const norm = this.normalizeMessageContent(raw.message);
                  const target = norm?.imageMessage || norm?.videoMessage || norm?.audioMessage || norm?.documentMessage || norm?.stickerMessage;
                  if (target && item.media) {
                    Object.assign(target, item.media);
                    this.providerStore?.saveRawMessage(raw);
                    this.emit("message-media-updated", {
                      providerMessageId: item.key.id,
                      conversationId: item.key.remoteJid,
                      error: item.error || null
                    });
                  }
                }
              }
            }
          }
        }

        // 10. Message Revokes & Deletions
        if (events["messages.delete"]) {
          const item = events["messages.delete"];
          if (Array.isArray(item?.keys)) {
            for (const key of item.keys) {
              // Baileys emits messages.delete for "delete for me" (app-state sync) and for a whole-chat clear.
              this.emit("message-deleted", {
                providerMessageId: key.id,
                conversationId: key.remoteJid ? this.canonicalJid(key.remoteJid) : null,
                scope: "me"
              });
            }
          }
        }

        // 11. Reactions
        if (events["messages.reaction"]) {
          const reactions = events["messages.reaction"];
          if (Array.isArray(reactions)) {
            for (const r of reactions) {
              this.emit("message-reaction", {
                providerMessageId: r.key?.id,
                conversationId: r.key?.remoteJid,
                senderId: r.key?.participant || r.key?.remoteJid,
                reaction: r.reaction?.text || "",
                timestamp: r.reaction?.senderTimestampMs ? new Date(Number(r.reaction.senderTimestampMs)).toISOString() : new Date().toISOString()
              });
            }
          }
        }

        // 12. Presence & Typing
        if (events["presence.update"]) {
          const { id, presences } = events["presence.update"];
          for (const [participant, p] of Object.entries(presences || {})) {
            this.emit("presence-updated", {
              conversationId: id,
              participantId: participant,
              presence: p.lastKnownPresence,
              lastSeen: p.lastSeen ? new Date(Number(p.lastSeen) * 1000).toISOString() : null
            });
          }
        }

        // 13. Blocklist
        if (events["blocklist.set"]) {
          const { blocklist } = events["blocklist.set"];
          this._blocklist = new Set(blocklist || []);
          this.emit("blocklist-updated", { blocklist: Array.from(this._blocklist) });
        }
        if (events["blocklist.update"]) {
          const { blocklist, type } = events["blocklist.update"];
          if (type === "add") {
            (blocklist || []).forEach(j => this._blocklist.add(j));
          } else if (type === "remove") {
            (blocklist || []).forEach(j => this._blocklist.delete(j));
          }
          this.emit("blocklist-updated", { blocklist: Array.from(this._blocklist) });
        }

        // 14. Calls
        if (events["call"]) {
          const calls = events["call"];
          if (Array.isArray(calls)) {
            for (const c of calls) {
              this.emit("call-received", {
                callId: c.id,
                from: c.from,
                isVideo: Boolean(c.isVideo),
                isGroup: Boolean(c.isGroup),
                status: c.status
              });
            }
          }
        }
      });

    } finally {
      this._isStarting = false;
    }
  }

  async _startSimulatedSession() {
    await this._noteNewLink();
    this.status = "qr_ready";
    this.qrCode = `appmage_wa_pair_${this.accountId}_${Date.now()}`;
    this.emit("qr-update", { qrCode: this.qrCode });
    this.emit("connection-state", { status: this.status, qrCode: this.qrCode });
    return this.getStatus();
  }

  _scheduleSaveContacts() {
    if (this._saveContactsTimer) return;
    this._saveContactsTimer = setTimeout(() => {
      this._saveContactsTimer = null;
      if (this._contactsStore && this.contactsCacheFile) {
        try {
          fs.promises.writeFile(this.contactsCacheFile, JSON.stringify(Array.from(this._contactsStore.values())), { encoding: "utf-8", mode: 0o600 }).catch(() => {});
        } catch {}
      }
    }, 15000);
    this._saveContactsTimer?.unref?.();
  }

  _scheduleSaveChats() {
    if (this._saveChatsTimer) return;
    this._saveChatsTimer = setTimeout(() => {
      this._saveChatsTimer = null;
      if (this._chatsStore && this.chatsCacheFile) {
        try {
          fs.promises.writeFile(this.chatsCacheFile, JSON.stringify(Array.from(this._chatsStore.values())), { encoding: "utf-8", mode: 0o600 }).catch(() => {});
        } catch {}
      }
    }, 5000);
  }

  async _cacheProfilePicture(jid, remoteUrl) {
    if (!jid || !remoteUrl || !/^https?:\/\//i.test(remoteUrl)) return null;
    const response = await fetch(remoteUrl, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Profile photo download failed (${response.status})`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length === 0 || buffer.length > 10 * 1024 * 1024) throw new Error("Invalid profile photo size");
    const contentType = response.headers.get("content-type") || "image/jpeg";
    const extension = contentType.includes("png") ? "png" : (contentType.includes("webp") ? "webp" : "jpg");
    return `/api/chat/media/${path.basename(await this._keepMedia("profile", jid, extension, buffer))}`;
  }

  // Baileys throws a Boom error for profilePictureUrl() failures; a genuine
  // "this contact has no photo set" comes back as a 404, while everything
  // else (network blip, rate limit, momentarily-locked privacy setting,
  // timeout) is transient and must NOT be cached as "confirmed no photo" --
  // confirmed live 2026-08-27 this was happening unconditionally, poisoning
  // the cache for a full week on any failure, which is what "profile
  // pictures don't sync" actually was: a transient error during initial
  // sync (very plausible -- contacts land in bulk before the connection/
  // privacy handshake is fully warmed up) permanently looked identical to
  // "this contact really has no photo."
  _isConfirmedNoPhoto(err) {
    return err?.output?.statusCode === 404 || err?.status === 404;
  }

  // Positive-cache TTL: a real photo change should surface well inside a
  // day, not the week-long TTL "no photo" results use (those genuinely
  // never change until someone sets one, so a long TTL there is fine).
  static RECONNECT_BASE_MS = 3000;
  static RECONNECT_MAX_MS = 5 * 60_000;
  static PHOTO_TTL_CONFIRMED_MS = 7 * 86400000;
  static PHOTO_TTL_FOUND_MS = 86400000;
  static PHOTO_TTL_TRANSIENT_FAILURE_MS = 5 * 60000;

  // Confirmed live 2026-08-27: this class used to define getProfilePicture
  // TWICE -- an earlier `({ jid })`-destructuring version (with the @lid
  // privacy-ID -> phone-JID fallback below) and this cache/TTL-aware one
  // (a bare string param). JS classes silently keep only the LAST
  // definition, so the @lid fallback was dead code, and the one real
  // caller -- WhatsAppBridgeServer's RPC dispatch, `case "getProfilePicture":
  // this.engine.getProfilePicture(params || {})` -- was passing an object
  // the surviving method never destructured, so `jid` inside it was
  // actually the whole `{jid: "..."}` object: every RPC-driven photo
  // lookup silently failed to match anything in the contacts/chats store.
  // Merged back into one method, in the `{ jid }` shape that call site
  // actually uses.
  async getProfilePicture({ jid }) {
    if (!jid || !this.sock || this.isTest) return null;
    // Privacy IDs (@lid) can't be queried directly for a profile photo;
    // resolve to the real phone-number JID if we've already linked one.
    let targetJid = jid;
    if (targetJid.endsWith("@lid")) {
      const contact = this._contactsStore?.get(jid);
      if (contact?.phone) {
        const cleanDigits = contact.phone.replace(/[^0-9]/g, "");
        if (cleanDigits) targetJid = `${cleanDigits}@s.whatsapp.net`;
      }
    }
    if (targetJid.endsWith("@lid")) return null;

    const contact = this._contactsStore?.get(targetJid) || this._chatsStore?.get(targetJid);
    const now = Date.now();
    const ttl = contact?.photoUrl
      ? WhatsAppBridgeEngine.PHOTO_TTL_FOUND_MS
      : (contact?.photoConfirmedNoPhoto ? WhatsAppBridgeEngine.PHOTO_TTL_CONFIRMED_MS : WhatsAppBridgeEngine.PHOTO_TTL_TRANSIENT_FAILURE_MS);

    if (contact?.photoCheckedAt && (now - contact.photoCheckedAt < ttl)) {
      return contact.photoUrl || null;
    }

    try {
      const url = await this.sock.profilePictureUrl(targetJid, "image");
      const localUrl = url ? await this._cacheProfilePicture(targetJid, url) : null;
      if (contact) {
        contact.photoUrl = localUrl;
        contact.photoConfirmedNoPhoto = false;
        contact.photoCheckedAt = now;
      }
      return localUrl;
    } catch (err) {
      if (contact) {
        contact.photoUrl = null;
        contact.photoConfirmedNoPhoto = this._isConfirmedNoPhoto(err);
        contact.photoCheckedAt = now;
      }
      return null;
    }
  }

  // Bounded FIFO -- a very large/old account's history sync could otherwise
  // surface an unbounded number of empty-content stubs. Capping means some
  // very old messages simply never get backfilled rather than growing this
  // queue (and the memory it holds) without limit; the trickle worker below
  // keeps draining it as long as more get added.
  static PLACEHOLDER_RESEND_QUEUE_MAX = 2000;
  static PLACEHOLDER_RESEND_INTERVAL_MS = 150;

  _enqueuePlaceholderResend(key) {
    if (!key?.id || this._placeholderResendQueued.has(key.id)) return;
    if (this._placeholderResendQueue.length >= WhatsAppBridgeEngine.PLACEHOLDER_RESEND_QUEUE_MAX) return;
    this._placeholderResendQueued.add(key.id);
    this._placeholderResendQueue.push(key);
    this._startPlaceholderResendWorker();
  }

  // The queue drains in plain FIFO order (whatever order history sync
  // happened to surface stubs in), which has nothing to do with what the
  // user is actually looking at right now. Confirmed live 2026-08-27, from
  // the user's own design ask: a conversation the user just opened, or one
  // currently scrolled into view in the conversation list, should have its
  // content resolved first -- moved to the FRONT of the queue rather than
  // waiting behind however many thousand other stubs happen to be ahead of
  // it. Still fully rate-limited by the same trickle worker (see
  // _startPlaceholderResendWorker) -- this only changes ORDER, never the
  // pacing, so it can't cause the request burst the queue exists to avoid.
  prioritizeConversation(rawJid) {
    if (!rawJid) return { moved: 0 };
    const jid = this.canonicalJid(rawJid);
    // Opening a conversation is a good moment to resolve its avatar if we
    // don't have one yet.
    const rec = this._contactsStore?.get(jid) || this._chatsStore?.get(jid);
    if (rec && !rec.photoUrl && !rec.photoConfirmedNoPhoto) this._invalidateAvatar(jid);

    const matching = [];
    const rest = [];
    for (const key of this._placeholderResendQueue) {
      (this.canonicalJid(key.remoteJid) === jid ? matching : rest).push(key);
    }
    if (matching.length === 0) return { moved: 0 };
    this._placeholderResendQueue = [...matching, ...rest];
    return { moved: matching.length };
  }

  _startPlaceholderResendWorker() {
    if (this._placeholderResendActive || this.isTest) return;
    this._placeholderResendActive = true;

    const processNext = async () => {
      if (!this.sock || this.status !== "connected" || this._placeholderResendQueue.length === 0) {
        this._placeholderResendActive = false;
        return;
      }
      const key = this._placeholderResendQueue.shift();
      try {
        // requestPlaceholderResend already de-dupes in-flight requests for
        // the same message id internally (Baileys' own placeholderResendCache);
        // this queue's own dedup (_placeholderResendQueued) only prevents
        // the SAME key being queued twice, and is intentionally never
        // cleared -- a message that never resolves shouldn't be retried
        // forever every time it's rediscovered.
        await this.sock.requestPlaceholderResend?.(key);
      } catch {}
      // One request every 150ms -- still a fixed-interval trickle, never a
      // burst, but the earlier 700ms was too conservative to be usable for
      // a real account's backlog (hundreds of conversations, confirmed
      // live 2026-08-27: "we'll need functionality first, no one will use
      // this the way it is now"). ~6.7 req/s against a single already-open
      // WhatsApp socket is nowhere near what would flag as abusive, and
      // each request is a tiny async round trip, not real CPU/network work
      // on this process's part.
      this._placeholderResendTimer = setTimeout(processNext, WhatsAppBridgeEngine.PLACEHOLDER_RESEND_INTERVAL_MS);
      this._placeholderResendTimer?.unref?.();
    };

    this._placeholderResendTimer = setTimeout(processNext, WhatsAppBridgeEngine.PLACEHOLDER_RESEND_INTERVAL_MS);
    this._placeholderResendTimer?.unref?.();
  }

  // Event-driven avatar fetching (spec §19). A JID enters the queue only via
  // an explicit invalidation (contacts.update imgUrl) or an explicit request
  // (requestAvatar RPC from the UI on an unknown avatar). No bulk scan, no
  // TTL timer walking every contact. Worker sleeps when the queue is empty.
  _invalidateAvatar(jid) {
    if (!jid || jid.includes("@broadcast") || jid.includes("@newsletter")) return;
    this._avatarQueue = this._avatarQueue || new Set();
    this._avatarQueue.add(jid);
    this._wakeAvatarWorker();
  }

  // Back-compat shim: some call sites still call wakePhotoWorker().
  wakePhotoWorker() { this._wakeAvatarWorker(); }

  _wakeAvatarWorker() {
    if (this._avatarTimer || !this.sock || this.status !== "connected" || this.isTest) return;
    if (!this._avatarQueue || this._avatarQueue.size === 0) return;

    const processNext = async () => {
      this._avatarTimer = null;
      if (!this.sock || this.status !== "connected" || !this._avatarQueue || this._avatarQueue.size === 0) return;
      const jid = this._avatarQueue.values().next().value;
      this._avatarQueue.delete(jid);
      // profilePictureUrl on an @lid JID returns 401 -- resolve to the PN JID
      // first (same as getProfilePicture's RPC path).
      let targetJid = jid;
      if (targetJid.endsWith("@lid")) {
        const pn = this._lidToPn.get(this.stripDevice(targetJid)) || this._contactsStore?.get(jid)?.phoneJid;
        if (pn && pn.endsWith("@s.whatsapp.net")) targetJid = pn;
        else { if (this._avatarQueue.size > 0) { this._avatarTimer = setTimeout(processNext, 1500); this._avatarTimer?.unref?.(); } return; }
      }
      try {
        const url = await this.sock.profilePictureUrl(targetJid, "image");
        const localUrl = url ? await this._cacheProfilePicture(targetJid, url) : null;
        for (const store of [this._contactsStore, this._chatsStore]) {
          for (const k of new Set([jid, targetJid])) {
            const rec = store?.get(k);
            if (rec) { rec.photoUrl = localUrl; rec.photoCheckedAt = Date.now(); rec.photoConfirmedNoPhoto = !localUrl; }
          }
        }
        if (localUrl) this.emit("contact-picture-updated", { jid, photoUrl: localUrl });
        this._scheduleSaveContacts();
        this._scheduleSaveChats();
      } catch (err) {
        for (const store of [this._contactsStore, this._chatsStore]) {
          const rec = store?.get(jid);
          if (rec) { rec.photoCheckedAt = Date.now(); rec.photoConfirmedNoPhoto = this._isConfirmedNoPhoto(err); }
        }
      }
      if (this._avatarQueue.size > 0) {
        this._avatarTimer = setTimeout(processNext, 1500);
        this._avatarTimer?.unref?.();
      }
    };
    this._avatarTimer = setTimeout(processNext, 1000);
    this._avatarTimer?.unref?.();
  }

  // Runs exactly once, the first time history sync reports "complete".
  // WhatsApp does NOT push pin/archive/mute in the initial app-state sync
  // (confirmed via deep capture: only regular_low arrives), and it never
  // pushes profile photos at all -- both must be pulled. This is the safe
  // moment: the initial burst is over and the socket is otherwise idle.
  _onHistorySettled() {
    if (this._historySettledRan) return;
    this._historySettledRan = true;

    // 1. Force the app-state collections that carry pin/archive/mute/star.
    //    resyncAppState emits chats.update {id, pinned} which addOrUpdateChat
    //    already handles. Best-effort: some builds reject unknown names.
    setTimeout(() => {
      this.resyncAppState({ collections: ["critical_unblock_low", "regular_high", "regular"] })
        .catch(e => diag("history.settled.resyncError", { error: String(e?.message || e) }));
    }, 3000);

    // 2. Warm avatars for every conversation we don't have a photo for, at a
    //    gentle cadence (the avatar worker itself paces at AVATAR_INTERVAL_MS).
    setTimeout(() => {
      let queued = 0;
      for (const ch of this._chatsStore?.values?.() || []) {
        if (ch.id.endsWith("@g.us")) continue;
        const rec = this._contactsStore?.get(ch.id);
        if (!ch.photoUrl && !rec?.photoUrl && !rec?.photoConfirmedNoPhoto) {
          this._invalidateAvatar(ch.id);
          queued++;
        }
      }
      diag("history.settled.avatarWarmup", { queued });
    }, 8000);
  }

  // Explicit UI-driven request for one avatar (unknown/missing in the UI).
  async requestAvatar({ jid }) {
    if (!jid) return { queued: false };
    this._invalidateAvatar(this.canonicalJid(jid));
    return { queued: true };
  }

  async getContacts() {
    const list = this._contactsStore ? Array.from(this._contactsStore.values()) : [];
    if (this.user && !list.some(c => c.id === this.user.id)) {
      const userPhone = this.user.phone || this.user.id.split("@")[0].split(":")[0];
      list.unshift({
        id: this.user.id,
        name: `${this.user.name || "WhatsApp User"} (Me)`,
        phone: userPhone.startsWith("+") ? userPhone : `+${userPhone}`,
        photoUrl: this.user.photoUrl || null,
        photoCheckedAt: Date.now()
      });
    }

    // Pure store read. Avatar fetching is event-driven (contacts.update
    // imgUrl) + explicit repair only -- see wakePhotoWorker callers.
    return list;
  }

  // Confirmed live 2026-08-27, user's own words comparing directly against
  // real WhatsApp Web/mobile ("whatsapp web correctly shows all data
  // exactly like the mobile client, we need to fix ours"): a conversation
  // whose one real message arrived BEFORE the verifiedBizName fix existed
  // never got its name corrected, since that resolution only ever runs at
  // message-ingest time (processIncomingMessage), not retroactively. The
  // raw WAMessage is still sitting in _rawMessagesCache (keyed by message
  // id, not by jid) for every message ever actually received, so this
  // scans it once (not per-conversation) to build a jid -> real name map,
  // letting getChats() below retroactively recover names it missed the
  // first time around, with no need to wait for a NEW message.
  _resolveNamesFromCachedMessages() {
    const byJid = new Map();
    for (const raw of this._rawMessagesCache.values()) {
      const jid = raw?.key?.remoteJid;
      const name = cleanName(raw?.verifiedBizName) || cleanName(raw?.pushName);
      if (jid && name && !byJid.has(jid)) byJid.set(jid, name);
    }
    return byJid;
  }

  async getChats() {
    // Pure store read -- no groupFetchAllParticipating, no photo-worker wake.
    // Group metadata is kept fresh from groups.upsert/groups.update events;
    // avatars are event-driven. Opening the client must not issue provider
    // operations while an initial history sync is in flight.
    if (!this._chatsStore) return [];

    const namesFromMessages = this._resolveNamesFromCachedMessages();
    const list = [];
    for (const ch of this._chatsStore.values()) {
      let contact = this._contactsStore?.get(ch.id);
      // Same @lid fix as addOrUpdateChat's own contact resolution (see its
      // comment) -- this is a SEPARATE, independent copy of that same
      // lookup, confirmed live 2026-08-27 to have the identical bug
      // (business/masked-account @lid JIDs never match the phone-string
      // loop below, since their numeric portion isn't a real phone number).
      if (!contact && ch.id.endsWith("@lid")) {
        const pnJid = this._lidToPn.get(ch.id);
        if (pnJid) contact = this._contactsStore?.get(pnJid);
      }
      if (!contact && this._contactsStore && !ch.id.endsWith("@lid")) {
        const phone = ch.id.split("@")[0].split(":")[0];
        const cleanPhone = phone.startsWith("+") ? phone : `+${phone}`;
        for (const cont of this._contactsStore.values()) {
          if (cont.phone === cleanPhone || cont.id?.startsWith(phone)) {
            contact = cont;
            break;
          }
        }
      }
      const honestFallback = ch.id.endsWith("@lid") ? "WhatsApp Business Account" : ch.name;
      const resolvedName = (cleanName(ch.name) || cleanName(contact?.name) || cleanName(contact?.notify) || cleanName(contact?.verifiedName) || namesFromMessages.get(ch.id) || honestFallback);
      const resolvedPhoto = ch.photoUrl || contact?.photoUrl || null;
      list.push({
        ...ch,
        name: resolvedName,
        photoUrl: resolvedPhoto
      });
    }
    return list;
  }

  simulateSuccessfulPairing(phone = "+1234567890", name = "Test User") {
    this.status = "connected";
    this.qrCode = null;
    this.user = { id: `${phone}@s.whatsapp.net`, name, phone };
    this.emit("connection-state", { status: this.status, user: this.user, newLink: this.newLink });
    return this.getStatus();
  }
}

export class WhatsAppBridgeServer {
  constructor({ accountId, socketPath, stateDir, isTest = false }) {
    this.accountId = accountId;
    this.socketPath = socketPath;
    this.isTest = isTest;
    this.engine = new WhatsAppBridgeEngine({ accountId, stateDir });
    this.server = null;
    this.clients = new Set();
  }

  async start() {
    await this.engine.init(this.isTest);

    const socketDir = path.dirname(this.socketPath);
    await fs.promises.mkdir(socketDir, { recursive: true, mode: 0o700 });

    try { await fs.promises.unlink(this.socketPath); } catch {}

    this.server = net.createServer((client) => {
      this.clients.add(client);
      let buffer = "";

      client.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        const lines = buffer.split("\n");
        buffer = lines.pop();

        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const req = JSON.parse(line);
            this._handleRpcRequest(client, req);
          } catch (err) {
            client.write(JSON.stringify({ error: `Invalid JSON RPC: ${err.message}` }) + "\n");
          }
        }
      });

      client.on("close", () => this.clients.delete(client));
      client.on("error", () => this.clients.delete(client));
    });

    const events = [
      "connection-state", "qr-update", "message-received", "message-status-updated",
      "message-edited", "message-deleted", "message-reaction", "presence-updated",
      "chat-received", "chat-deleted", "contacts-updated", "contact-picture-updated",
      "group-participants-changed", "blocklist-updated", "call-received"
    ];

    for (const evt of events) {
      this.engine.on(evt, (data) => this._broadcastEvent(evt, data));
    }

    return new Promise((resolve, reject) => {
      this.server.listen(this.socketPath, async () => {
        try { await fs.promises.chmod(this.socketPath, 0o600); } catch {}
        resolve();
      });
      this.server.on("error", reject);
    });
  }

  async stop() {
    await this.engine.disconnect();
    for (const client of this.clients) {
      try { client.destroy(); } catch {}
    }
    this.clients.clear();
    return new Promise((resolve) => {
      if (this.server) {
        this.server.close(async () => {
          try { await fs.promises.unlink(this.socketPath); } catch {}
          resolve();
        });
      } else {
        resolve();
      }
    });
  }

  _broadcastEvent(event, data) {
    const payload = JSON.stringify({ event, data }) + "\n";
    for (const client of this.clients) {
      try { client.write(payload); } catch {}
    }
  }

  async _handleRpcRequest(client, { id, method, params, number }) {
    if (WA_DIAG) {
      // Provider-touching = issues a WhatsApp socket operation (not a pure
      // local store read). Used for the client-open-during-sync audit.
      const PROVIDER_TOUCHING = new Set([
        "pair", "connect", "logout", "resetPairingLocally", "requestFullResync",
        "sendMessage", "sendMedia", "sendReaction", "pinMessage", "editMessage",
        "deleteMessage", "readMessages", "downloadMessageMedia", "sendPresence",
        "chatModify", "updateBlockStatus", "onWhatsApp", "createGroup",
        "groupParticipantsUpdate", "groupMembers", "groupLeave", "groupUpdateSubject", "groupUpdateDescription",
        "groupInviteCode", "getProfilePicture", "requestOlderHistory",
        "getChats" /* triggers groupFetchAllParticipating + photo worker */,
        "getContacts" /* seeds photo worker */
      ]);
      this._diagRpcCounts = this._diagRpcCounts || {};
      this._diagRpcCounts[method] = (this._diagRpcCounts[method] || 0) + 1;
      diag("rpc.call", {
        at: new Date().toISOString(), method,
        providerTouching: PROVIDER_TOUCHING.has(method),
        historyState: this.engine?.historySync?.state || null,
        countThisMethod: this._diagRpcCounts[method]
      });
    }
    try {
      // The session service may not know yet that another number was linked: what it sends is still the old one's.
      const linked = String(this.engine?.user?.phone || "").replace(/[^0-9]/g, "");
      if (number && linked && linked !== number) throw new Error("WhatsApp bridge not connected (state: another number is linked)");
      let result;
      switch (method) {
        case "pair":
          result = await this.engine.pair();
          break;
        case "connect":
          result = await this.engine.connect();
          break;
        case "linkSettled":
          result = await this.engine.linkSettled();
          break;
        case "disconnect":
          result = await this.engine.disconnect();
          break;
        case "logout":
          result = await this.engine.logout();
          break;
        case "resetPairingLocally":
          result = await this.engine.resetPairingLocally();
          break;
        case "getStatus":
          result = this.engine.getStatus();
          break;
        case "setNetwork":
          result = this.engine.setNetwork(params || {});
          break;
        case "requestFullResync":
          result = await this.engine.requestFullResync();
          break;
        case "allocateMessageId":
          result = { messageId: this.engine.allocateMessageId() };
          break;
        case "sendMessage":
          result = await this.engine.sendMessage(params || {});
          break;
        case "sendMedia":
          result = await this.engine.sendMedia(params || {});
          break;
        case "sendReaction":
          result = await this.engine.sendReaction(params || {});
          break;
        case "pinMessage":
          result = await this.engine.pinMessage(params || {});
          break;
        case "editMessage":
          result = await this.engine.editMessage(params || {});
          break;
        case "deleteMessage":
          result = await this.engine.deleteMessage(params || {});
          break;
        case "readMessages":
          result = await this.engine.readMessages(params || {});
          break;
        case "downloadMessageMedia":
          result = await this.engine.downloadMessageMedia(params || {});
          break;
        case "sendPresence":
          result = await this.engine.sendPresence(params || {});
          break;
        case "chatModify":
          result = await this.engine.chatModify(params || {});
          break;
        case "updateBlockStatus":
          result = await this.engine.updateBlockStatus(params || {});
          break;
        case "onWhatsApp":
          result = await this.engine.onWhatsApp(params || {});
          break;
        case "createGroup":
          result = await this.engine.createGroup(params || {});
          break;
        case "groupParticipantsUpdate":
          result = await this.engine.groupParticipantsUpdate(params || {});
          break;
        case "groupMembers":
          result = await this.engine.groupMembers(params || {});
          break;
        case "groupLeave":
          result = await this.engine.groupLeave(params || {});
          break;
        case "groupUpdateSubject":
          result = await this.engine.groupUpdateSubject(params || {});
          break;
        case "groupUpdateDescription":
          result = await this.engine.groupUpdateDescription(params || {});
          break;
        case "groupInviteCode":
          result = await this.engine.groupInviteCode(params || {});
          break;
        case "getContacts":
          result = await this.engine.getContacts();
          break;
        case "getChats":
          result = await this.engine.getChats();
          break;
        case "getProfilePicture":
          result = await this.engine.getProfilePicture(params || {});
          break;
        case "requestAvatar":
          result = await this.engine.requestAvatar(params || {});
          break;
        case "getJidMap":
          result = Object.fromEntries(this.engine._lidToPn || []);
          break;
        case "resolveDisplayName":
          result = await this.engine.resolveDisplayName(params || {});
          break;
        case "getMessages":
          result = await this.engine.getMessages(params || {});
          break;
        case "prioritizeConversation":
          result = this.engine.prioritizeConversation(params?.jid);
          break;
        case "requestOlderHistory":
          result = await this.engine.requestOlderHistory(params || {});
          break;
        case "replayRawHistory":
          result = await this.engine.replayRawHistory();
          break;
        case "resyncAppState":
          result = await this.engine.resyncAppState(params || {});
          break;
        case "simulatePairing":
          result = this.engine.simulateSuccessfulPairing(params?.phone, params?.name);
          break;
        default:
          throw new Error(`Unknown method: ${method}`);
      }
      client.write(JSON.stringify({ id, result }) + "\n");
    } catch (err) {
      client.write(JSON.stringify({ id, error: err.message }) + "\n");
    }
  }
}

// CLI entry point
if (import.meta.main || (process.argv[1] && process.argv[1].endsWith("bridge-server.js"))) {
  const args = process.argv.slice(2);
  let accountId = "default";
  let socketPath = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--account" && args[i + 1]) accountId = args[++i];
    if (args[i] === "--socket" && args[i + 1]) socketPath = args[++i];
  }

  if (!socketPath) {
    socketPath = idPath(path.join(RUNTIME_DIR, "appmage", "whatsapp"), accountId, ".sock");
  }

  const server = new WhatsAppBridgeServer({ accountId, socketPath });
  server.start().then(() => {
    log.info(`Listening on Unix socket: ${socketPath}`);
  }).catch(err => {
    log.error("Failed to start:", err);
    process.exit(1);
  });
}
