// The machine agent's half of the device channel: a pipe, not an end. It maps a
// channel's local user to that user's session socket and passes frames both ways. It never sees
// plaintext (the session's RemoteAssistantBridge runs the crypto) and never starts a session:
// with no session running it answers "no-session" and MageLink offers a remote login.
//
//   manager -> agent   device-channel-open | device-channel-frame | device-channel-close
//   agent  -> session  open | frame | close            (LocalFrames on device-channel.sock)
//   session -> agent   frame | close
//   agent  -> manager  device-channel-frame | device-channel-close
import net from "node:net";
import { execFile } from "node:child_process";
import path from "node:path";
import { readFile, readdir, stat } from "node:fs/promises";
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { FrameDecoder, encodeFrame } from "./LocalFrames.js";

const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const CHANNEL_RE = /^[A-Za-z0-9-]{8,64}$/;
const MAX_DATA = 1024 * 1024 + 4096;
export const SOCKET_NAME = "device-channel.sock";

export class DeviceChannelRouter extends BaseClass {
  /**
   * @param {{ send: (frame)=>boolean, machineId: ()=>string, sessionRoot?: string, passwdPath?: string,
   *           connect?: (socketPath)=>net.Socket }} options
   */
  constructor({ send, machineId, sessionRoot = "/run/appmage/sessions", passwdPath = "/etc/passwd", connect = null } = {}, appServer = null) {
    super(appServer);
    Object.assign(this, { send, machineId, sessionRoot, passwdPath });
    this.useNss = passwdPath === "/etc/passwd";
    this.connect = connect || ((p) => net.createConnection(p));
    this.links = new Map(); // uid -> { conn, ready: Promise, channels: Set }
    this.channels = new Map(); // channelId -> uid
  }

  static handles(frame) {
    return typeof frame?.type === "string" && frame.type.startsWith("device-channel-");
  }

  async handle(frame) {
    const channelId = String(frame?.channelId || "");
    if (!CHANNEL_RE.test(channelId)) return;
    if (frame.type === "device-channel-open") return this._open(channelId, frame);
    const uid = this.channels.get(channelId);
    const link = uid !== undefined ? this.links.get(uid) : null;
    if (frame.type === "device-channel-frame") {
      if (!link) return this._closeToManager(channelId, "closed", "This channel is not open on the machine.");
      if (typeof frame.data !== "string" || frame.data.length > MAX_DATA) return;
      return this._write(link, { type: "frame", channelId, data: frame.data });
    }
    if (frame.type === "device-channel-close") {
      this.channels.delete(channelId);
      link?.channels.delete(channelId);
      if (link) this._write(link, { type: "close", channelId, reason: String(frame.reason || "closed").slice(0, 64) });
    }
  }

  async _open(channelId, frame) {
    const localUser = String(frame.localUser || "");
    if (!USER_RE.test(localUser)) return this._closeToManager(channelId, "refused", "No valid local user.");
    if (this.channels.has(channelId)) return this._closeToManager(channelId, "refused", "Channel id in use.");
    const uid = await this._uidOf(localUser);
    // uid range: a device reaches a person's session only, never the live one
    if (uid === null || uid < 1000) return this._closeToManager(channelId, "refused", "That user does not exist on this machine.");
    const socketPath = path.join(this.sessionRoot, String(uid), SOCKET_NAME);
    const running = await stat(socketPath).then((s) => s.isSocket(), () => false);
    if (!running) return this._noSession(channelId, localUser);
    let link;
    try { link = await this._link(uid, socketPath); }
    catch { return this._noSession(channelId, localUser); }
    this.channels.set(channelId, uid);
    link.channels.add(channelId);
    this._write(link, { type: "open", channelId, machineId: this.machineId(), localUser, deviceId: frame.deviceId || null, hello: frame.hello || null, iceServers: Array.isArray(frame.iceServers) ? frame.iceServers.slice(0, 6) : [] });
  }

  _noSession(channelId, localUser) {
    this.log.info("DeviceChannelRouter: no running session for the channel's user", { channelId, localUser });
    return this._closeToManager(channelId, "no-session", `${localUser} is not signed in on this machine.`, { remoteLogin: true });
  }

  async _uidOf(username) {
    try {
      const text = await readFile(this.passwdPath, "utf8");
      for (const line of text.split("\n")) {
        const [name, , uid] = line.split(":");
        if (name === username) return Number(uid);
      }
    } catch {}
    // systemd-homed and other userdb users are not in /etc/passwd: ask NSS (nss-systemd).
    if (!this.useNss) return null;
    return new Promise((resolve) => {
      execFile("getent", ["passwd", username], { timeout: 3000 }, (error, stdout) => {
        const uid = error ? NaN : Number(String(stdout).split(":")[2]);
        resolve(Number.isInteger(uid) ? uid : null);
      });
    });
  }

  _link(uid, socketPath) {
    const existing = this.links.get(uid);
    if (existing && !existing.conn.destroyed) return existing.ready.then(() => existing);
    const conn = this.connect(socketPath);
    const link = { conn, channels: new Set() };
    link.ready = new Promise((resolve, reject) => {
      conn.once("connect", resolve);
      conn.once("error", reject);
    });
    const decoder = new FrameDecoder((msg) => this._fromSession(uid, link, msg));
    conn.on("data", (chunk) => { try { decoder.push(chunk); } catch { conn.destroy(); } });
    conn.on("error", () => {});
    conn.on("close", () => {
      if (this.links.get(uid) === link) this.links.delete(uid);
      for (const channelId of link.channels) {
        this.channels.delete(channelId);
        this._closeToManager(channelId, "session-ended", "The person's session on this machine ended.");
      }
      link.channels.clear();
    });
    this.links.set(uid, link);
    return link.ready.then(() => link, (error) => { this.links.delete(uid); throw error; });
  }

  _fromSession(uid, link, msg) {
    const channelId = String(msg?.channelId || "");
    if (!link.channels.has(channelId)) return;
    if (msg.type === "frame" && typeof msg.data === "string") {
      this.send({ type: "device-channel-frame", channelId, data: msg.data });
    } else if (msg.type === "close") {
      link.channels.delete(channelId);
      this.channels.delete(channelId);
      this._closeToManager(channelId, String(msg.reason || "closed").slice(0, 64), msg.message ? String(msg.message).slice(0, 300) : null,
        /^[A-Z][A-Z_]{2,63}$/.test(msg.code) ? { code: msg.code } : {});
    }
  }

  _write(link, message) {
    try { link.conn.write(encodeFrame(message)); } catch {}
  }

  _closeToManager(channelId, reason, message = null, extra = {}) {
    if (reason === "refused") this.log.warn("DeviceChannelRouter: device channel refused", { channelId, error: message });
    this.send({ type: "device-channel-close", channelId, reason, ...(message ? { message } : {}), ...extra });
  }

  /** The manager link dropped: every channel is gone with it. */
  closeAll(reason = "machine-offline") {
    for (const [channelId, uid] of this.channels) {
      const link = this.links.get(uid);
      if (link) { this._write(link, { type: "close", channelId, reason }); link.channels.delete(channelId); }
    }
    this.channels.clear();
  }

  /**
   * A machine-wide notice to every running session: {type:"device-revoked", payload}
   * or {type:"link-up"}. Returns how many sessions it reached.
   */
  async broadcast(message) {
    let uids = [];
    try { uids = (await readdir(this.sessionRoot)).filter((n) => /^[1-9][0-9]{3,9}$/.test(n)).map(Number); } catch {}
    let reached = 0;
    for (const uid of uids) {
      const socketPath = path.join(this.sessionRoot, String(uid), SOCKET_NAME);
      if (!(await stat(socketPath).then((s) => s.isSocket(), () => false))) continue;
      try { this._write(await this._link(uid, socketPath), message); reached++; } catch {}
    }
    return reached;
  }

  /** Drops every session link (the agent is stopping). */
  stop() {
    this.closeAll("machine-offline");
    for (const link of this.links.values()) link.conn.destroy();
    this.links.clear();
  }
}
