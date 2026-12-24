// A MageLink phone's camera as this computer's webcam, on the person's terms.
//
// appmage-streamd (camera ingress, src/camera/mod.rs) holds a phone's camera track and, on its
// first frame, asks here over a user-only socket ($XDG_RUNTIME_DIR/appmage-remote-camera/camera.sock,
// directory 0700, socket 0600; streamd runs as this user for shadow sessions):
//
//   streamd -> {"t":"camera-request","sessionId":...,"codec":...}\n
//   here    -> {"t":"allow"}\n | {"t":"deny","code":...,"reason":...}\n
//
// A paired device whose Screen and control is on Allow is not asked about again: its camera starts at once
// (specs/device-permissions.md). For every other viewer
// the answer is the person's, from a humanOnly system dialog (the Assistant and automation
// can't answer it; Don't allow is the default; Escape or no answer in time = deny). After
// "allow" the connection stays open as the lease: while it is open the panel's camera
// indicator names the phone camera (CameraPrivacy.setRemoteCameras). When streamd closes it
// (the phone stopped, the session ended, streamd died) the indicator goes away.
// One question at a time; after Don't allow, 60 s of quiet answer "deny" without asking. A question
// that could not be shown is no refusal: its own code, and the next request asks again.
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdir, chmod, rm } from "node:fs/promises";
import { askPerson } from "../../desktop/PersonQuestion.js";

const QUIET_AFTER_DENY_MS = 60_000;
const MAX_LINE = 4096;
const NOT_ALLOWED = { code: "CAMERA_NOT_ALLOWED", reason: "The machine did not allow the camera." };

export function remoteCameraSocketPath(env = process.env, uid = process.getuid?.()) {
  const runtime = env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  return path.join(runtime, "appmage-remote-camera", "camera.sock");
}

/** The question on the machine's screen. Returns "allow" | "deny"; throws when it could not be shown. */
export function createRemoteCameraPrompter(appServer) {
  return ({ sessionId }) => askPerson(appServer, (t) => ({
    title: t("Use a phone camera as this computer's webcam?"),
    message: [
      t("Someone connected to this computer with MageLink (remote session {session}) wants to send their phone's camera here. Apps on this computer could then show and record it.", { session: String(sessionId || "").slice(0, 8) }),
      t("While it is on, the camera indicator in the panel shows it. It stops when they stop it or the remote session ends."),
    ].join(" "),
  }));
}

export class RemoteCameraConsent {
  /**
   * @param {{ ask: (req) => Promise<"allow"|"deny">, allowed?: (sessionId: string) => Promise<boolean>, onChange: (cameras) => void, socketPath: string,
   *           now?: () => number, log?: object }} options
   */
  constructor({ ask, allowed = async () => false, onChange, socketPath, now = Date.now, log = null }) {
    Object.assign(this, { ask, allowed, onChange, socketPath, now, log });
    this.live = new Map(); // connection -> { sessionId, since }
    this.asking = false;
    this.quietUntil = 0;
  }

  async start() {
    const dir = path.dirname(this.socketPath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    await rm(this.socketPath, { force: true });
    this.server = net.createServer((conn) => this.accept(conn));
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.socketPath, resolve);
    });
    await chmod(this.socketPath, 0o600);
  }

  accept(conn) {
    let buffer = "";
    let handled = false;
    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      if (handled) return;
      buffer += chunk;
      if (buffer.length > MAX_LINE) return conn.destroy();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      handled = true;
      let request = null;
      try { request = JSON.parse(buffer.slice(0, end)); } catch { /* answered below */ }
      this.answer(conn, request).catch((error) => {
        this.log?.warn?.("RemoteCamera: answer failed", { error: error?.message });
        conn.destroy();
      });
    });
    conn.on("error", () => {});
    conn.on("close", () => {
      if (this.live.delete(conn)) this.changed();
    });
  }

  async answer(conn, request) {
    const reply = (value) => { if (!conn.destroyed) conn.write(`${JSON.stringify(value)}\n`); };
    if (request?.t !== "camera-request") return reply({ t: "deny", reason: "Bad request." }), conn.end();
    const sessionId = String(request.sessionId || "");
    if (await this.isAllowed(sessionId)) return this.goLive(conn, sessionId, reply);
    if (this.asking) return reply({ t: "deny", code: "CAMERA_ALREADY_ASKING", reason: "Someone at the machine is already being asked." }), conn.end();
    if (this.now() < this.quietUntil) return reply({ t: "deny", ...NOT_ALLOWED }), conn.end();
    this.asking = true;
    let decision = "deny";
    try {
      decision = await this.ask({ sessionId, codec: String(request.codec || "") });
    } catch (error) {
      this.log?.warn?.("RemoteCamera: the question could not be shown", { error: error?.message });
      reply({ t: "deny", code: "CAMERA_QUESTION_NOT_SHOWN", reason: "This computer could not show its question about the camera, so nobody answered it." });
      return conn.end();
    } finally {
      this.asking = false;
    }
    if (decision !== "allow" || conn.destroyed) {
      if (decision !== "allow") this.quietUntil = this.now() + QUIET_AFTER_DENY_MS;
      reply({ t: "deny", ...NOT_ALLOWED });
      return conn.end();
    }
    this.goLive(conn, sessionId, reply);
  }

  /** Not knowing is no: then the person is asked. */
  async isAllowed(sessionId) {
    try { return await this.allowed(sessionId) === true; } catch (error) {
      this.log?.warn?.("RemoteCamera: what this device may do could not be read; asking", { error: error?.message });
      return false;
    }
  }

  goLive(conn, sessionId, reply) {
    if (conn.destroyed) return; // the phone stopped meanwhile
    this.live.set(conn, { sessionId, since: new Date(this.now()).toISOString() });
    reply({ t: "allow" });
    this.log?.info?.("RemoteCamera: a phone camera is live", { sessionId });
    this.changed();
  }

  cameras() { return [...this.live.values()]; }

  changed() { this.onChange?.(this.cameras()); }

  async stop() {
    for (const conn of this.live.keys()) conn.destroy();
    this.live.clear();
    await new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    await rm(this.socketPath, { force: true }).catch(() => {});
  }
}

/** OSConfigurationService helper: the consent socket, in a person's session only. Started from
 * onInitialize, which the service runs as the session's owner (file access needs that context). */
export default class RemoteCamera {
  constructor(service, { autoStart = true } = {}) {
    this.service = service;
    this.autoStart = autoStart;
    this.consent = null;
  }

  async onInitialize() {
    if (!this.autoStart || this.consent) return;
    const uid = process.getuid?.();
    let username = process.env.USER || "";
    try { username = os.userInfo().username || username; } catch { /* no passwd entry */ }
    if (!(uid >= 1000) || username === "greeter") return;
    const service = this.service;
    const consent = new RemoteCameraConsent({
      ask: createRemoteCameraPrompter(service?.appServer),
      allowed: async (sessionId) => (await service.appServer.getService("DeviceTrustService")).desktopIsAllowed(sessionId),
      onChange: (cameras) => service?.helpers?.CameraPrivacy?.setRemoteCameras?.(cameras),
      socketPath: remoteCameraSocketPath(),
      log: service?.log,
    });
    try {
      await consent.start();
      this.consent = consent;
      service?.log?.info?.("RemoteCamera: phone camera consent socket ready", { socketPath: consent.socketPath });
    } catch (error) {
      service?.log?.warn?.("RemoteCamera: could not open the phone camera socket", { error: error?.message });
    }
  }

  getRemoteCameras() { return this.consent?.cameras() || []; }

  onDestroy() { this.consent?.stop().catch(() => {}); }
}
