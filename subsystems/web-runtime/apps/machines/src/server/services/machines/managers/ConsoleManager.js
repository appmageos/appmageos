import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import { open as openFile, lstat, rm as removeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { Logger, childEnvironment } from "@appmage/app-sdk/server";

/**
 * ConsoleManager — Coordinates Native SurfaceHost and Fallback WebRTC Console Sessions
 *
 * Local Native Path:
 *  Incus VM -> SPICE socket -> appmage-spice-viewer -> Wayland -> SurfaceHost -> DOM slot
 *
 * Remote WebRTC Fallback (preserved strictly for /try remote web access):
 *  Incus VM -> spice_webrtc_bridge.py -> WebRTC -> <video>
 */
/** How long the page of a window may take to connect again before it counts as closed. A live page needs a tenth of a second. */
const BACK_WITHIN_MS = 3000;

const VM_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/u;

/** The only SPICE socket a console may use is the one derived from the VM's own runtime name; nothing else is accepted. */
export function spiceSocketFor(vmName, requested = null) {
  if (typeof vmName !== "string" || !VM_NAME.test(vmName)) throw Object.assign(new Error("Invalid virtual machine name"), { code: "INVALID_VM_NAME" });
  const derived = `/run/incus/${vmName}/qemu.spice`;
  if (requested && requested !== derived) throw Object.assign(new Error("A console socket path cannot be supplied"), { code: "INVALID_SPICE_SOCKET" });
  return derived;
}

export class ConsoleManager {
  constructor(options = {}) {
    this.bridgeDir = options.bridgeDir || null;
    this.viewerBin = options.viewerBin || "/usr/bin/appmage-spice-viewer";
    this.viewerTries = options.viewerTries || 30; // each 100 ms
    this.bridgeVm = null; // the VM whose bridge answers offers and candidates
    this.bridges = new Map(); // vmName -> bridge process
    this.appServer = options.appServer || null;
    this.log = Logger.getLogger("machines-console-manager");
    this.activeSessions = new Map(); // sessionId -> sessionDetails
    this.nativeSessions = new Map(); // sessionId -> { proc, slotId, token, controlSocketPath, owner }
    this.watchedSockets = new WeakSet(); // connections of windows whose end is awaited, once each
    this.backWithinMs = options.backWithinMs ?? BACK_WITHIN_MS;
    this.startingSessions = new Set(); // { owner, left } of displays whose viewer isn't ready yet
  }

  // --- Local Native SurfaceHost Console Path ---

  async startNativeSession({ componentId, vmName = "ubuntu-3d-vm", spiceSocket = null, slotId, hostViewId = 0, x = 0, y = 0, width = 960, height = 600, owner = null }) {
    const targetSpice = spiceSocketFor(vmName, spiceSocket);
    const sessionId = `native-${componentId || vmName}`;

    this.log.info(`Starting native SurfaceHost console session '${sessionId}' for VM '${vmName}' on ${targetSpice}`);

    // Ensure previous native session for this component is cleaned up
    if (this.nativeSessions.has(sessionId)) {
      await this.closeNativeSession(sessionId);
    }

    const compositor = this.appServer ? await this.appServer.getService("AppMageCompositorService") : null;
    if (!compositor) {
      throw new Error("AppMageCompositorService is unavailable for native SurfaceHost embedding");
    }

    const effectiveSlotId = slotId || `slot-${sessionId}`;

    // 1. Create slot in Wayfire
    const slotRes = await compositor.call("appmage/surface-host/create-slot", {
      slotId: effectiveSlotId,
      hostViewId: hostViewId || 0,
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
      visible: true
    });

    if (slotRes.error) {
      throw new Error(`Failed to create SurfaceHost slot: ${slotRes.error}`);
    }

    const token = slotRes.embed_token || slotRes.token;
    if (!token) {
      throw new Error("Wayfire SurfaceHost did not return an embed token");
    }

    // 2. Spawn minimal standalone SPICE viewer
    const viewerBin = this.viewerBin;
    if (!fs.existsSync(viewerBin)) {
      throw new Error(`Viewer binary ${viewerBin} not found`);
    }

    const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
    const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
    const controlSocketPath = `${runtimeDir}/appmage/spice/control-${token}.sock`;

    const viewerProc = spawn(viewerBin, [
      "--socket", targetSpice,
      "--embed-token", token,
      "--width", String(Math.round(width || 800)),
      "--height", String(Math.round(height || 600))
    ], {
      env: childEnvironment({ WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY || "wayland-1", XDG_RUNTIME_DIR: runtimeDir }),
      stdio: ["pipe", "pipe", "pipe"]
    });

    viewerProc.on("error", (err) => {
      this.log.error(`appmage-spice-viewer process error for ${sessionId}: ${err.message}`);
    });

    viewerProc.on("exit", (code, signal) => {
      this.log.info(`appmage-spice-viewer exited for ${sessionId} (code=${code}, signal=${signal})`);
      // A viewer that was told to quit may end after the next one for this machine is up: only its own entry goes with it.
      if (this.nativeSessions.get(sessionId)?.proc === viewerProc) this.nativeSessions.delete(sessionId);
    });

    // 3. Poll for control socket ready (max 3 seconds)
    const starting = { owner, left: false };
    this.startingSessions.add(starting);
    let ready = false;
    for (let i = 0; i < this.viewerTries && !ready && viewerProc.exitCode === null && !viewerProc.signalCode; i++) {
      await new Promise(r => setTimeout(r, 100));
      ready = fs.existsSync(controlSocketPath);
    }
    this.startingSessions.delete(starting);
    if (!ready || starting.left) {
      // Not a session: the window would stay black, and every key and screenshot would fail. The window now tries the other way.
      try { viewerProc.kill("SIGTERM"); } catch {}
      await compositor.call("appmage/surface-host/destroy-slot", { slotId: effectiveSlotId }).catch(() => {});
      throw Object.assign(new Error("The viewer for this display did not start"), { code: "VIEWER_NOT_STARTED" });
    }

    const sessionData = {
      mode: "native",
      sessionId,
      slotId: effectiveSlotId,
      token,
      controlSocketPath,
      proc: viewerProc,
      vmName,
      owner,
      spiceSocket: targetSpice,
      createdAt: new Date().toISOString()
    };

    this.nativeSessions.set(sessionId, sessionData);

    return {
      mode: "native",
      sessionId,
      slotId: effectiveSlotId,
      token,
      controlSocketPath
    };
  }

  async sendControlCommand(sessionId, command, { timeoutMs = 3000 } = {}) {
    const session = this.nativeSessions.get(sessionId);
    if (!session || !session.controlSocketPath) {
      throw new Error(`Native console session '${sessionId}' is not active`);
    }

    return new Promise((resolve, reject) => {
      const client = net.createConnection(session.controlSocketPath, () => {
        const payload = typeof command === "string" ? command : JSON.stringify(command);
        client.write(payload + "\n");
      });

      let buf = "";
      client.on("data", chunk => {
        buf += chunk.toString("utf8");
        if (buf.includes("\n")) {
          client.end();
          try {
            resolve(JSON.parse(buf.trim()));
          } catch {
            resolve({ raw: buf.trim() });
          }
        }
      });

      client.on("error", (err) => {
        reject(new Error(`Failed to send command to viewer control socket: ${err.message}`));
      });

      const timeout = setTimeout(() => {
        client.destroy();
        reject(new Error("Viewer control command timed out"));
      }, timeoutMs);

      client.on("close", () => clearTimeout(timeout));
    });
  }

  /** The only directory the viewer may write screenshots into (it enforces the same boundary natively). */
  screenshotDir() {
    const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
    return path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`, "appmage", "spice-shots");
  }

  hasNativeSession(sessionId) { return this.nativeSessions.has(sessionId); }

  /**
   * Independent read of the viewer's own state. A reply that is not a well-formed ok status is an error, never "unknown but fine".
   * fullscreen_confirmed comes from the GTK window-state event, while fullscreen is only the requested flag.
   */
  async viewerStatus(sessionId) {
    const reply = await this.sendControlCommand(sessionId, { cmd: "status" });
    if (reply?.status !== "ok" || typeof reply.auto_scale !== "boolean") throw new Error("The console viewer returned no status");
    // A field the viewer did not report is null (unknown), never false: verification must not read absence as an observation.
    const observed = value => (typeof value === "boolean" ? value : null);
    const count = value => (Number.isInteger(value) && value >= 0 ? value : null);
    return {
      connected: observed(reply.connected), displayActive: observed(reply.display_active), autoScale: reply.auto_scale,
      fullscreenRequested: observed(reply.fullscreen), fullscreenConfirmed: observed(reply.fullscreen_confirmed), windowStateSeen: observed(reply.window_state_seen),
      grabActive: observed(reply.grab_active), mouseGrabbed: observed(reply.mouse_grabbed), keyboardGrabbed: observed(reply.keyboard_grabbed),
      combosQueued: count(reply.combos_queued), lastCombo: typeof reply.last_combo === "string" ? reply.last_combo : null
    };
  }

  /**
   * Capture a screenshot into the per-user screenshot directory under a server-chosen name, then verify the file on disk: a real
   * regular file (not a link) owned by this user, of the reported size, with a PNG signature and the reported dimensions.
   */
  async captureScreenshot(sessionId) {
    const name = `shot-${randomUUID()}.png`;
    const expected = path.join(this.screenshotDir(), name);
    let reply;
    try {
      // The viewer encodes and writes off its UI thread and replies when done (its own deadline is 15 s).
      reply = await this.sendControlCommand(sessionId, { cmd: "screenshot", path: name }, { timeoutMs: 20_000 });
    } catch (error) {
      await removeFile(expected, { force: true }).catch(() => {});
      throw error;
    }
    try {
      return await this.verifyScreenshot(expected, name, reply);
    } catch (error) {
      await removeFile(expected, { force: true }).catch(() => {});   // never leave an unreported or unverified file behind
      throw error;
    }
  }

  async verifyScreenshot(expected, name, reply) {
    if (reply?.status !== "ok") throw new Error(`The console viewer refused the screenshot: ${String(reply?.message || "no reply").slice(0, 120)}`);
    if (reply.path !== expected) throw new Error("The console viewer wrote the screenshot somewhere unexpected");
    const info = await lstat(expected);
    const uid = typeof process.getuid === "function" ? process.getuid() : info.uid;
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== uid || info.size !== Number(reply.bytes) || info.size < 33) throw new Error("The screenshot file failed verification");
    const handle = await openFile(expected, "r");
    try {
      const head = Buffer.alloc(33);
      await handle.read(head, 0, 33, 0);
      const signature = head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const width = head.readUInt32BE(16);
      const height = head.readUInt32BE(20);
      if (!signature || head.subarray(12, 16).toString("latin1") !== "IHDR" || width !== Number(reply.width) || height !== Number(reply.height) || width < 1 || height < 1) throw new Error("The screenshot is not a valid PNG of the reported size");
      return { name, path: expected, bytes: info.size, width, height, verified: true };
    } finally {
      await handle.close();
    }
  }

  /** Awaits the end of the window behind a connection and returns its name as the owner of displays. A page that only lost its connection keeps them. */
  async watchWindow(socket) {
    if (!socket?.id) return null;
    const pages = this.appServer ? (await this.appServer.getService("UiControllerService").catch(() => null))?.clients : null;
    const owner = pages?.get(socket.id)?.controllerInstanceId || socket.id;
    this.watchConnection(socket, owner, pages);
    return owner;
  }

  watchConnection(socket, owner, pages) {
    if (this.watchedSockets.has(socket)) return;
    this.watchedSockets.add(socket);
    socket.on("disconnect", () => {
      const timer = setTimeout(() => {
        const back = [...(pages?.values() || [])].find((page) => page.controllerInstanceId === owner && page.socket && page.socket.id !== socket.id);
        if (back) this.watchConnection(back.socket, owner, pages);
        else this.ownerGone(owner).catch((error) => this.log.warn("The display of a closed window was not ended", { error: error?.message }));
      }, this.backWithinMs);
      timer.unref?.();
    });
  }

  /**
   * The window that showed the displays is gone and could not say so. A viewer without its window keeps its place on the screen,
   * unseen, and takes every click meant for the launcher and the menus.
   */
  async ownerGone(owner) {
    for (const starting of this.startingSessions) if (starting.owner === owner) starting.left = true;
    const left = [...this.nativeSessions].filter(([, session]) => owner && session.owner === owner);
    for (const [sessionId] of left) await this.closeNativeSession(sessionId);
  }

  async closeNativeSession(sessionId) {
    const session = this.nativeSessions.get(sessionId);
    if (!session) return false;

    this.log.info(`Closing native console session ${sessionId}`);

    // Try graceful quit via control socket first
    try {
      await this.sendControlCommand(sessionId, { cmd: "quit" });
    } catch {
      // If socket failed, kill process directly
      try { session.proc?.kill("SIGTERM"); } catch {}
    }

    // Destroy Wayfire slot
    const compositor = this.appServer ? await this.appServer.getService("AppMageCompositorService") : null;
    if (compositor && session.slotId) {
      await compositor.call("appmage/surface-host/destroy-slot", { slotId: session.slotId }).catch(() => {});
    }

    this.nativeSessions.delete(sessionId);
    return true;
  }

  // --- Remote WebRTC Fallback Path (Preserved Strictly for External /try Web Access) ---

  /** One private socket per VM in the account's runtime folder; the bridge never opens a network port. */
  bridgeSocket(vmName) {
    if (typeof vmName !== "string" || !VM_NAME.test(vmName)) throw Object.assign(new Error("Invalid virtual machine name"), { code: "INVALID_VM_NAME" });
    const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`;
    return path.join(this.bridgeDir || path.join(runtime, "appmage", "console"), `${vmName}.sock`);
  }

  async _bridgeRequest(method, route, body = null, vmName = this.bridgeVm) {
    if (!vmName) throw new Error("No console session is open");
    const socketPath = this.bridgeSocket(vmName);
    return new Promise((resolve, reject) => {
      const options = {
        socketPath,
        method,
        path: route,
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "AppMageOS-ConsoleManager/1.0"
        }
      };

      const req = http.request(options, (res) => {
        let data = "";
        res.on("data", chunk => { data += chunk; });
        res.on("end", () => {
          try {
            const parsed = data ? JSON.parse(data) : {};
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve(parsed);
            } else {
              reject(new Error(parsed.error || `Bridge API Error HTTP ${res.statusCode}: ${data}`));
            }
          } catch {
            resolve(data);
          }
        });
      });

      req.on("error", (err) => {
        this.log.debug(`Bridge daemon request error: ${err.message}`);
        reject(err);
      });

      if (body) {
        req.write(typeof body === "string" ? body : JSON.stringify(body));
      }
      req.end();
    });
  }

  async isBridgeAvailable(vmName = this.bridgeVm) {
    try {
      const res = await this._bridgeRequest("GET", "/health", null, vmName);
      return res?.status === "ok";
    } catch {
      return false;
    }
  }

  async ensureBridge(vmName = "ubuntu-3d-vm", spiceSocket = null) {
    const defaultSpice = spiceSocket || `/run/incus/${vmName}/qemu.spice`;
    this.bridgeVm = vmName;
    if (await this.isBridgeAvailable(vmName)) {
      return true;
    }
    this.log.info(`Auto-spawning spice_webrtc_bridge for '${vmName}' on ${defaultSpice}`);
    try {
      const bridgeProc = spawn("python3", [
        "/usr/share/appmage/web-runtime/machines-bridge/spice_webrtc_bridge.py",
        "--spice-socket", defaultSpice,
        "--signaling-socket", this.bridgeSocket(vmName)
      ], {
        env: childEnvironment(),
        detached: true,
        stdio: "ignore"
      });
      bridgeProc.on("error", (err) => this.log.error(`Console bridge failed to start: ${err.message}`));
      bridgeProc.on("exit", () => { if (this.bridges.get(vmName) === bridgeProc) this.bridges.delete(vmName); });
      bridgeProc.unref();
      this.bridges.set(vmName, bridgeProc);

      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 150));
        if (await this.isBridgeAvailable(vmName)) {
          this.log.info("spice_webrtc_bridge is healthy and ready.");
          return true;
        }
      }
    } catch (err) {
      this.log.error(`Failed to auto-spawn spice_webrtc_bridge: ${err.message}`);
    }
    return false;
  }

  async handleOffer(offerSdp) {
    try {
      const res = await this._bridgeRequest("POST", "/offer", { sdp: offerSdp });
      return res?.sdp || null;
    } catch (err) {
      this.log.error(`Bridge handleOffer error: ${err.message}`);
      return null;
    }
  }

  async addCandidate(candidate, sdpMLineIndex = 0) {
    try {
      await this._bridgeRequest("POST", "/candidate", { candidate, sdpMLineIndex });
      return true;
    } catch (err) {
      this.log.debug(`Bridge candidate relay error: ${err.message}`);
      return false;
    }
  }

  async getCandidates() {
    try {
      const res = await this._bridgeRequest("GET", "/candidates");
      return Array.isArray(res) ? res : [];
    } catch {
      return [];
    }
  }

  async requestConsoleSession(vmName, spiceSocket = null) {
    const defaultSpice = spiceSocketFor(vmName, spiceSocket);
    await this.ensureBridge(vmName, defaultSpice);
    this.log.info(`Requesting WebRTC fallback console session for VM '${vmName}' on ${defaultSpice}`);

    const sessionDescriptor = {
      sessionId: `session-${vmName}`,
      instanceName: vmName,
      createdAt: new Date().toISOString()
    };
    this.activeSessions.set(sessionDescriptor.sessionId, sessionDescriptor);
    return sessionDescriptor;
  }

  async closeConsoleSession(sessionId) {
    if (this.nativeSessions.has(sessionId)) {
      return await this.closeNativeSession(sessionId);
    }
    this.log.info(`Closing WebRTC console session ${sessionId}`);
    const vmName = this.activeSessions.get(sessionId)?.instanceName;
    this.activeSessions.delete(sessionId);
    this.bridges.get(vmName)?.kill("SIGTERM");
    if (this.bridgeVm === vmName) this.bridgeVm = null;
    return true;
  }

  listActiveSessions() {
    const active = Array.from(this.activeSessions.values());
    const native = Array.from(this.nativeSessions.values()).map(s => ({
      sessionId: s.sessionId,
      mode: "native",
      vmName: s.vmName,
      slotId: s.slotId,
      createdAt: s.createdAt
    }));
    return [...active, ...native];
  }
}
