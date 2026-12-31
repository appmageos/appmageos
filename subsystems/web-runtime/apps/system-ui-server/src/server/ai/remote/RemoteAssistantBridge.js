// RemoteAssistantBridge (design §7.1): the person's Assistant, reached from MageLink.
//
// Lives in the user session. Listens on /run/appmage/sessions/<uid>/device-channel.sock, whose
// directory is this user's own (0700) with an ACL for appmage-agent only: the machine agent hands
// over device channels from the agent manager here, and this end runs the channel's crypto
// (MachineChannel), so the agent manager and the machine agent only carry ciphertext.
//
// Transport (direct wherever possible): the relay carries the
// handshake and the WebRTC offer/answer, inside the encrypted records, so the relay cannot swap
// the DTLS fingerprints. Then a peer-to-peer RTCDataChannel (ICE with the account's appmage-edge
// STUN and TURN from the portal, nothing else: appmage-mesh-network.md P4-TURN) carries the same
// records; device-rtc-peer.py runs GStreamer webrtcbin for it.
// The relay data path is the last resort, when WebRTC is unavailable.
//
// Once a channel is ready it accepts the allow-listed Assistant calls (RemoteAssistantAllowList)
// and forwards the Assistant window's events. Calls run as this session's user with app id
// org.appmage.MageLink and the device id in the request context; permission profiles, approvals
// and job grants apply unchanged. A turn keeps running when the phone drops,
// and ends when the channel is closed as "revoked": the device, or its right, was removed.
import { ownerContext } from "../../helpers/session-owner.js";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { unlink, chmod, mkdir, open as openFile, rename, stat } from "node:fs/promises";
import { BaseClass, childEnvironment, childInput, idPath } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { DevTicketGate, FileMachineKey, TrustServiceGate, requestDigest } from "./DeviceChannelTrust.js";
import { MachineChannel, APP_ID } from "./MachineChannel.js";
import { FrameDecoder, encodeFrame } from "./LocalFrames.js";
import { MAX_PENDING_CALLS, REMOTE_EVENTS, REMOTE_METHODS } from "./RemoteAssistantAllowList.js";
import { RemoteVoice } from "./RemoteVoice.js";
import { DeviceDesktops } from "./DeviceDesktops.js";
import { serverText } from "../../desktop/serverText.js";

export const SOCKET_NAME = "device-channel.sock";
const MAX_CHANNELS = 8;
// Dropped channels remembered per device: their turns may still run when its access is taken away.
const MAX_DROPPED = 50;
export const REVOKED = "revoked";
const RTC_PEER = path.join(path.dirname(fileURLToPath(import.meta.url)), "device-rtc-peer.py");
const MAX_ICE_SERVERS = 6;
// Data-channel messages stay well under SCTP's usual 64 KiB limit: a bigger record goes in pieces
// ({t:"frag", d} … then the last piece as a plain {t:"frag", d, end:true}), joined before decryption.
export const RTC_FRAGMENT = 16 * 1024;
const MAX_RTC_RECORD = 1024 * 1024 * 2;

export function fragment(text, size = RTC_FRAGMENT) {
  if (text.length <= size) return [text];
  const parts = [];
  for (let i = 0; i < text.length; i += size) parts.push(JSON.stringify({ t: "frag", d: text.slice(i, i + size), ...(i + size >= text.length ? { end: true } : {}) }));
  return parts;
}

export class Defragmenter {
  constructor() { this.parts = []; this.size = 0; }
  /** Returns a whole record's text, or null while pieces are still coming. */
  push(text) {
    if (!text.startsWith('{"t":"frag"')) return text;
    const piece = JSON.parse(text);
    this.parts.push(String(piece.d || ""));
    this.size += this.parts.at(-1).length;
    if (this.size > MAX_RTC_RECORD) throw new Error("record too large");
    if (!piece.end) return null;
    const whole = this.parts.join("");
    this.parts = []; this.size = 0;
    return whole;
  }
}

export function defaultSocketPath(uid = process.getuid?.() ?? 1000) {
  return path.join(process.env.APPMAGE_SESSION_ROOT || "/run/appmage/sessions", String(uid), SOCKET_NAME);
}

const remoteContext = (extra) => ({ ...ownerContext(os.userInfo()), appId: APP_ID, ...extra });

const isStubTicket = (ticket) => {
  if (ticket?.stub === true) return true;
  if (typeof ticket?.payload === "string") { try { return JSON.parse(ticket.payload)?.stub === true; } catch { return false; } }
  return false;
};

function cleanIceServers(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, MAX_ICE_SERVERS).map((s) => ({
    urls: (Array.isArray(s?.urls) ? s.urls : [s?.urls]).filter((u) => typeof u === "string" && /^(stun|turns?):[A-Za-z0-9.:\-[\]?=&_]+$/.test(u)).slice(0, 4),
    ...(typeof s?.username === "string" ? { username: s.username.slice(0, 200) } : {}),
    ...(typeof s?.credential === "string" ? { credential: s.credential.slice(0, 200) } : {}),
  })).filter((s) => s.urls.length);
}

export class RemoteAssistantBridge extends BaseClass {
  /**
   * @param {object} appServer  the session facade: getService, io, getContextManager
   * @param {{ socketPath?, machineKey?, gate?, devGate?, allowDevTickets?, grantAccess?, localUser?,
   *           rtcPeer?: () => ChildProcess|null, now? }} options
   */
  constructor(appServer, options = {}) {
    super(appServer);
    this.appServer = appServer;
    this.socketPath = options.socketPath || defaultSocketPath();
    this.machineKey = options.machineKey || new FileMachineKey();
    this.gate = options.gate || new TrustServiceGate(() => this.appServer.getService("DeviceTrustService"));
    this.allowDevTickets = options.allowDevTickets ?? process.env.APPMAGE_DEVICE_CHANNEL_DEV_TICKETS === "1";
    this.devGate = options.devGate || new DevTicketGate();
    this.grantAccess = options.grantAccess || null;
    this.localUser = options.localUser || os.userInfo().username;
    this.rtcPeer = options.rtcPeer || (() => spawn("python3", [RTC_PEER], { env: childEnvironment(), stdio: ["pipe", "pipe", "pipe"] }));
    this.now = options.now || Date.now;
    this.uploadDir = options.uploadDir || path.join(os.homedir(), "Assistant", "Uploads");
    this.voiceSessionFactory = options.voiceSessionFactory || null;
    this.channels = new Map(); // channelId -> { channel, conn, pending, ready, rtc, iceServers }
    this.desktops = new DeviceDesktops({ appServer });
    this.dropped = new Map(); // deviceId -> ids of its channels that dropped
    this.server = null;
    this.connections = new Set();
    this._eventHandlers = null;
  }

  async start() {
    await unlink(this.socketPath).catch(() => {});
    this.server = net.createServer((conn) => this._accept(conn));
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.socketPath, () => { this.server.off("error", reject); resolve(); });
    });
    await chmod(this.socketPath, 0o600).catch(() => {});
    if (this.grantAccess) await this.grantAccess(this.socketPath);
    this.log.info("RemoteAssistantBridge: listening for device channels", { socket: this.socketPath, devTickets: this.allowDevTickets });
  }

  async stop() {
    for (const id of [...this.channels.keys()]) this._closeChannel(id, "closed", "The session is ending.");
    this._unsubscribeEvents();
    const server = this.server;
    this.server = null;
    if (server) {
      const closed = new Promise((resolve) => server.close(() => resolve()));
      for (const conn of this.connections) conn.destroy();
      // A connection still closing must not hold the session's shutdown.
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 1000).unref?.())]);
    }
    await unlink(this.socketPath).catch(() => {});
  }

  // ---- the machine agent's connection ----------------------------------------------------------

  _accept(conn) {
    if (!this.server) { conn.destroy(); return; }
    this.connections.add(conn);
    const decoder = new FrameDecoder((frame) => this._fromAgent(conn, frame).catch((error) => {
      this.log.warn("RemoteAssistantBridge: frame failed", { channelId: frame?.channelId, error: error?.message });
    }));
    conn.on("data", (chunk) => {
      try { decoder.push(chunk); } catch { conn.destroy(); }
    });
    conn.on("close", () => {
      this.connections.delete(conn);
      for (const [id, entry] of this.channels) if (entry.conn === conn) this._closeChannel(id, "machine-agent-gone", null, { notify: false });
    });
    conn.on("error", () => {});
  }

  _toAgent(conn, message) {
    if (conn.destroyed) return false;
    try { conn.write(encodeFrame(message)); return true; } catch { return false; }
  }

  async _fromAgent(conn, frame) {
    // Machine-wide notices the agent passes to every session (device revocations).
    if (frame?.type === "device-revoked") return this._trustCall("handleRevocation", frame.payload);
    if (frame?.type === "link-up") return this._trustCall("syncRevocations");
    if (frame?.type === "device-desktop") return this.desktops.ask(frame, { reply: (message) => this._toAgent(conn, message), onClose: (fn) => conn.on("close", fn), end: () => conn.end() });
    const channelId = String(frame?.channelId || "");
    if (!/^[A-Za-z0-9-]{8,64}$/.test(channelId)) return;
    if (frame.type === "open") return this._open(conn, channelId, frame);
    const entry = this.channels.get(channelId);
    if (!entry || entry.conn !== conn) return;
    if (frame.type === "frame" && typeof frame.data === "string") return entry.channel.receive(frame.data);
    if (frame.type === "close") return this._closeChannel(channelId, frame.reason || "closed", null, { notify: false });
  }

  async _trustCall(method, payload) {
    try {
      const svc = await this.appServer.getService("DeviceTrustService");
      const result = await svc?.[method]?.(payload);
      this.log.info(`RemoteAssistantBridge: DeviceTrustService.${method}`, { ok: result?.ok ?? true, deviceId: result?.deviceId || null });
    } catch (error) {
      this.log.warn(`RemoteAssistantBridge: DeviceTrustService.${method} failed`, { error: error?.message });
    }
  }

  async _open(conn, channelId, frame) {
    const refuse = (reason, message) => {
      this.log.warn("RemoteAssistantBridge: device channel refused", { channelId, reason, error: message });
      return this._toAgent(conn, { type: "close", channelId, reason, message });
    };
    if (this.channels.has(channelId)) return refuse("refused", "Channel id in use.");
    if (this.channels.size >= MAX_CHANNELS) return refuse("busy", "Too many device channels on this session.");
    if (frame.localUser !== this.localUser) return refuse("refused", "This channel is for another user.");
    const stub = isStubTicket(frame.hello?.ticket);
    if (stub && !this.allowDevTickets) return refuse("refused", "This machine does not accept development tickets.");
    const entry = { conn, pending: 0, ready: false, rtc: null, iceServers: cleanIceServers(frame.iceServers) };
    entry.channel = new MachineChannel({
      channelId, machineId: String(frame.machineId || ""), localUser: this.localUser,
      machineKey: this.machineKey, gate: stub ? this.devGate : this.gate,
      send: (data) => this._toAgent(conn, { type: "frame", channelId, data }),
      onReady: (info) => {
        entry.ready = true;
        entry.ticketVerified = info.ticketVerified === true;
        entry.approvals = info.approvals === true; // a browser device has no presence key
        this._subscribeEvents();
        this.log.info("RemoteAssistantBridge: device channel ready", { channelId, deviceId: info.deviceId, ticketVerified: info.ticketVerified });
      },
      onMessage: (message) => this._onMessage(channelId, entry, message),
      onDeviceSwitch: () => this._maybeSwitch(channelId, entry),
      onClose: (reason, message, code) => this._closeChannel(channelId, reason, message, { code }),
    }, this.appServer);
    this.channels.set(channelId, entry);
    await entry.channel.open(frame.hello).catch((error) => {
      this.log.warn("RemoteAssistantBridge: device channel refused", { channelId, error: error?.message });
    });
  }

  _closeChannel(channelId, reason, message = null, { notify = true, code = null } = {}) {
    const entry = this.channels.get(channelId);
    if (!entry) return;
    this.channels.delete(channelId);
    if (entry.channel.state !== "closed") entry.channel.close(reason, message);
    this._stopRtc(entry);
    if (entry.viewing) Promise.resolve(this.appServer.getService("AIAgentService")).then((service) => service.viewerGone(`device:${channelId}`)).catch(() => {});
    const deviceId = entry.channel.device?.deviceId;
    if (reason === REVOKED) {
      // The voice session ends after its turns are taken, so they are counted as stopped.
      this._endTurns(channelId, entry).finally(() => entry.voice?.stop().catch(() => {}));
    } else {
      entry.voice?.stop().catch(() => {});
      if (entry.ready && deviceId) this._remember(deviceId, channelId);
    }
    for (const up of entry.uploads?.values() || []) up.handle?.close().catch(() => {});
    if (notify) this._toAgent(entry.conn, { type: "close", channelId, reason, ...(message ? { message } : {}), ...(code ? { code } : {}) });
    if (![...this.channels.values()].some((e) => e.ready)) this._unsubscribeEvents();
    this.log.info("RemoteAssistantBridge: device channel closed", { channelId, reason });
  }

  _remember(deviceId, channelId) {
    const ids = [...(this.dropped.get(deviceId) || []), channelId].slice(-MAX_DROPPED);
    this.dropped.delete(deviceId);
    this.dropped.set(deviceId, ids);
    if (this.dropped.size > MAX_DROPPED) this.dropped.delete(this.dropped.keys().next().value);
  }

  /**
   * The channel's access was taken away: the turns it started end, also those the same device
   * started before its connection dropped and it came back on this channel. The person at the
   * screen is told once, and only when something was stopped.
   */
  async _endTurns(channelId, entry) {
    if (!entry.ready) return;
    const { deviceId, name } = entry.channel.device;
    const origins = [channelId, ...(this.dropped.get(deviceId) || [])];
    this.dropped.delete(deviceId);
    try {
      const service = await this.appServer.getService("AIAgentService");
      const { stopped } = await this._as({ requestId: `device:${channelId}:revoked`, channel: "device", deviceId }, () => service.stopTurnsFrom(origins));
      if (!stopped) return;
      const t = await serverText(this.appServer);
      const notifications = await this.appServer.getService("OSNotificationService");
      await notifications?.addNotification?.({
        id: `device-access-ended-${channelId}`, title: t("Assistant"),
        text: t("{device} no longer has access to this computer, so the Assistant stopped what it was doing for it.", { device: name || t("A device") }),
        appName: t("Assistant"), appId: "org.appmage.Agent", icon: "bi-phone", category: "system", urgency: "normal",
      });
    } catch (error) {
      this.log.error("RemoteAssistantBridge: ending a removed device's turns failed", { channelId, error: error?.message });
    }
  }

  // ---- WebRTC ---------------------------------------------------------------------------------

  _rtc(channelId, entry, message) {
    const kind = message.kind;
    if (kind === "offer" && typeof message.sdp === "string" && message.sdp.length < 64 * 1024) {
      if (entry.rtc) this._stopRtc(entry);
      let child;
      try { child = this.rtcPeer(); } catch { child = null; }
      if (!child) return entry.channel.sendMessage({ t: "rtc", kind: "unavailable" });
      entry.rtc = { child, open: false };
      const decoder = new LineDecoder((msg) => this._fromPeer(channelId, entry, child, msg));
      child.stdout.on("data", (chunk) => decoder.push(chunk));
      child.stderr?.on("data", (chunk) => this.log.debug?.("device-rtc-peer stderr", { channelId, text: String(chunk).slice(0, 400) }));
      child.on("error", () => this._peerGone(channelId, entry, child, "no-webrtc"));
      child.on("exit", () => this._peerGone(channelId, entry, child, "exited"));
      this._toPeer(entry, { t: "offer", sdp: message.sdp, iceServers: entry.iceServers });
      return;
    }
    if (kind === "ice" && entry.rtc && (typeof message.candidate === "string" || message.candidate === null)) {
      return this._toPeer(entry, { t: "ice", candidate: message.candidate, sdpMLineIndex: Number(message.sdpMLineIndex) || 0 });
    }
    if (kind === "stats" && entry.rtc) return this._toPeer(entry, { t: "stats" });
  }

  _toPeer(entry, message) {
    try { childInput(entry.rtc?.child)?.write(JSON.stringify(message) + "\n"); } catch {}
  }

  _fromPeer(channelId, entry, child, msg) {
    if (entry.rtc?.child !== child) return;
    if (msg.t === "answer") return entry.channel.sendMessage({ t: "rtc", kind: "answer", sdp: String(msg.sdp || "") });
    if (msg.t === "ice") return entry.channel.sendMessage({ t: "rtc", kind: "ice", candidate: msg.candidate, sdpMLineIndex: msg.sdpMLineIndex });
    if (msg.t === "open") {
      entry.rtc.open = true;
      return this._maybeSwitch(channelId, entry);
    }
    if (msg.t === "message" && typeof msg.data === "string") {
      let whole;
      try { whole = (entry.rtc.defrag ||= new Defragmenter()).push(msg.data); } catch (error) { return this._closeChannel(channelId, "bad-record", error.message); }
      return whole === null ? undefined : entry.channel.receiveRtc(whole);
    }
    if (msg.t === "stats") {
      this.log.info("RemoteAssistantBridge: WebRTC candidate pairs", { channelId, pairs: msg.pairs });
      return entry.channel.sendMessage({ t: "rtc", kind: "stats", pairs: Array.isArray(msg.pairs) ? msg.pairs.slice(0, 20) : [] });
    }
    if (msg.t === "closed") return this._peerGone(channelId, entry, child, String(msg.reason || "closed"));
    if (msg.t === "log") this.log.info("device-rtc-peer", { channelId, message: String(msg.message || "").slice(0, 300) });
  }

  /** Records go peer to peer once the device has switched and this end's data channel is open. */
  _maybeSwitch(channelId, entry) {
    if (!entry.rtc?.open || entry.channel.path.in !== "rtc" || entry.channel.path.out === "rtc") return;
    entry.channel.switchToRtc((text) => { for (const piece of fragment(text)) this._toPeer(entry, { t: "send", data: piece }); });
    this.log.info("RemoteAssistantBridge: data channel open; records go peer to peer", { channelId });
    setTimeout(() => this._toPeer(entry, { t: "stats" }), 1500).unref?.();
  }

  _peerGone(channelId, entry, child, reason) {
    if (entry.rtc?.child !== child) return;
    const wasOpen = entry.rtc.open;
    entry.rtc = null;
    try { child.kill(); } catch {}
    // Records already go peer to peer: losing the path loses the channel (the device reconnects).
    if (wasOpen && entry.channel.path.out === "rtc") return this._closeChannel(channelId, "rtc-lost", "The direct connection dropped.");
    entry.channel.sendMessage({ t: "rtc", kind: "unavailable", reason });
  }

  _stopRtc(entry) {
    const rtc = entry.rtc;
    entry.rtc = null;
    if (!rtc) return;
    try { childInput(rtc.child).end(JSON.stringify({ t: "close" }) + "\n"); } catch {}
    setTimeout(() => { try { rtc.child.kill(); } catch {} }, 500).unref?.();
  }

  // ---- events ---------------------------------------------------------------------------------

  _subscribeEvents() {
    const io = this.appServer?.io;
    if (this._eventHandlers || typeof io?.on !== "function") return;
    this._eventHandlers = REMOTE_EVENTS.map((topic) => {
      const handler = (data) => this._broadcast(topic, data);
      io.on(topic, handler);
      return [topic, handler];
    });
  }

  _unsubscribeEvents() {
    if (!this._eventHandlers) return;
    for (const [topic, handler] of this._eventHandlers) this.appServer?.io?.off?.(topic, handler);
    this._eventHandlers = null;
  }

  _broadcast(topic, data) {
    const extra = topic === "agent:approval-request" && data?.id ? { requestDigest: requestDigest(data) } : {};
    for (const entry of this.channels.values()) {
      if (entry.ready) entry.channel.sendMessage({ t: "event", topic, data: data ?? null, ...extra });
    }
  }

  // ---- calls ----------------------------------------------------------------------------------

  async _onMessage(channelId, entry, message) {
    if (message?.t === "rtc") return this._rtc(channelId, entry, message);
    if (message?.t === "audio") return entry.voice?.audio(message.d);
    if (message?.t !== "call") return;
    const id = message.id;
    const reply = (body) => entry.channel.sendMessage({ t: "result", id, ...body });
    const fail = (code, msg) => reply({ ok: false, error: { code, message: msg } });
    if (typeof id !== "number" && typeof id !== "string") return;
    const spec = Object.prototype.hasOwnProperty.call(REMOTE_METHODS, message.method) ? REMOTE_METHODS[message.method] : null;
    if (!spec) return fail("NOT_ALLOWED", `${String(message.method).slice(0, 100)} is not available from a device.`);
    if (entry.pending >= MAX_PENDING_CALLS) return fail("TOO_MANY_REQUESTS", "Too many calls in flight.");
    const parsed = spec.schema.safeParse(message.params ?? undefined);
    if (!parsed.success) return fail("INVALID_ARGS", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 400));
    if (typeof spec.verified === "function" && spec.verified(parsed.data) && !(entry.ticketVerified && entry.approvals)) {
      return fail("NEEDS_VERIFIED_DEVICE", "Only a signed-in AppMage Link device that can approve steps can widen what the Assistant may do unasked.");
    }
    entry.pending++;
    try {
      const result = await this._run(channelId, entry, message.method, spec, parsed.data);
      reply({ ok: true, result: result ?? null });
    } catch (error) {
      fail(error?.code || "FAILED", String(error?.message || error).slice(0, 1000));
    } finally {
      entry.pending--;
    }
  }

  _as(extra, fn) {
    const cm = this.appServer.getContextManager?.();
    return typeof cm?.run === "function" ? cm.run(remoteContext(extra), fn) : fn();
  }

  async _run(channelId, entry, method, spec, params) {
    const service = await this.appServer.getService("AIAgentService");
    const device = entry.channel.device;
    const extra = { requestId: `device:${channelId}:${method}`, rpcMethod: method, deviceId: device.deviceId, channel: "device" };
    const run = (fn) => this._as(extra, fn);
    service.turnOrigins?.belongsTo?.(channelId, device.deviceId);
    if (spec.voice) return run(() => this._voice(entry, spec.voice, params, remoteContext({ ...extra, turnOrigin: channelId })));
    if (spec.upload) return this._upload(entry, params);
    if (spec.viewing) {
      entry.viewing = true;
      const result = await run(() => spec.run(service, params, { origin: channelId, deviceId: device.deviceId }));
      if (this.channels.get(channelId) !== entry) service.viewerGone(`device:${channelId}`); // it left meanwhile
      return result;
    }
    if (!spec.approval) return run(() => spec.run(service, params, { origin: channelId }));
    return run(() => this._answerApproval(service, entry, params));
  }

  // ---- voice mode -----------------------------------------------------------------------------

  async _voice(entry, action, params, context) {
    if (action === "start") {
      if (![...this.channels.values()].includes(entry)) throw Object.assign(new Error("The connection ended."), { code: "CHANNEL_CLOSED" });
      entry.voice ||= new RemoteVoice({ appServer: this.appServer, send: (m) => entry.channel.sendMessage(m), sessionFactory: this.voiceSessionFactory });
      return entry.voice.start({ threadId: params?.threadId || null, requestContext: context });
    }
    if (!entry.voice) return { success: true, inactive: true };
    if (action === "stop") return entry.voice.stop();
    if (action === "interrupt") return entry.voice.interrupt();
    if (action === "mute") return entry.voice.setMuted(params.muted);
    throw Object.assign(new Error("Unknown voice action."), { code: "INVALID_ARGS" });
  }

  // ---- attachments ----------------------------------------------------------------------------

  /** Pieces in order into a hidden .part file; the last one renames it and returns its path. */
  async _upload(entry, { uploadId, name, index, total, size, dataBase64 }) {
    const err = (code, message) => Object.assign(new Error(message), { code });
    entry.uploads ||= new Map();
    let up = entry.uploads.get(uploadId);
    if (index === 0) {
      if (up || entry.uploads.size >= 4) throw err("TOO_MANY_REQUESTS", "Too many uploads at once.");
      await mkdir(this.uploadDir, { recursive: true, mode: 0o700 });
      const part = path.join(this.uploadDir, `.${path.basename(idPath("", uploadId, ".part"))}`);
      up = { part, name: safeFileName(name), total, size, written: 0, next: 0, handle: await openFile(part, "wx", 0o600) };
      entry.uploads.set(uploadId, up);
    }
    if (!up || up.next !== index || up.total !== total) throw err("INVALID_ARGS", "Upload pieces must arrive in order.");
    const chunk = Buffer.from(dataBase64, "base64");
    if (up.written + chunk.length > up.size) {
      entry.uploads.delete(uploadId);
      await up.handle.close().catch(() => {});
      await unlink(up.part).catch(() => {});
      throw err("INVALID_ARGS", "The file is larger than announced.");
    }
    await up.handle.write(chunk);
    up.written += chunk.length;
    up.next++;
    if (up.next < up.total) return { received: up.written };
    entry.uploads.delete(uploadId);
    await up.handle.close();
    const final = await freePath(this.uploadDir, up.name);
    await rename(up.part, final);
    this.log.info("RemoteAssistantBridge: attachment received", { bytes: up.written });
    return { path: final, bytes: up.written };
  }

  /**
   * An approval from the device: an envelope signed by its presence key (the approval envelope format), bound
   * to the request it showed (requestDigest), answered through the approval router as "device".
   */
  async _answerApproval(service, entry, { approvalId, approval }) {
    const err = (code, message) => Object.assign(new Error(message), { code });
    const request = (await service.listApprovalRequests({})).find((r) => r.id === approvalId);
    if (!request) throw err("TARGET_NOT_FOUND", "No such approval request.");
    const channel = entry.channel;
    const { decision } = await channel.gate.verifyApproval(approval, {
      deviceId: channel.device.deviceId, requestId: approvalId, requestDigest: requestDigest(request),
      presenceKey: channel.device.presenceKey, machineId: channel.machineId,
    });
    const approved = decision === "allow";
    // A command as administrator needs the system password dialog on the machine.
    if (approved && request.elevation) throw err("NEEDS_MACHINE", "This needs the administrator password on the machine; it can only be denied from a device.");
    return service.answerApproval(approvalId, approved, { channel: "device" });
  }
}

/** A plain file name: no directories, no leading dot, no control characters. */
export function safeFileName(name) {
  const base = String(name || "").split(/[\\/]/u).pop().replace(/[\u0000-\u001f\u007f]/gu, "").replace(/^\.+/u, "").trim().slice(0, 120);
  return base || "attachment";
}

async function freePath(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length) || "attachment";
  for (let i = 0; i < 1000; i++) {
    const candidate = path.join(dir, i ? `${stem} (${i})${ext}` : name);
    try { await stat(candidate); } catch { return candidate; }
  }
  return path.join(dir, `${stem}-${Date.now()}${ext}`);
}

class LineDecoder {
  constructor(onLine) { this.onLine = onLine; this.text = ""; }
  push(chunk) {
    this.text += chunk.toString("utf8");
    if (this.text.length > 4 * 1024 * 1024) { this.text = ""; return; }
    let i;
    while ((i = this.text.indexOf("\n")) >= 0) {
      const line = this.text.slice(0, i);
      this.text = this.text.slice(i + 1);
      if (!line.trim()) continue;
      try { this.onLine(JSON.parse(line)); } catch {}
    }
  }
}
