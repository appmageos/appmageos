import { stat } from "node:fs/promises";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { withDeadline } from "../helpers/online-gate.js";
import RemoteDisplayTarget from "./remote-session/RemoteDisplayTarget.js";
import RemoteRootClient from "./remote-session/RemoteRootClient.js";
import RemoteSessionRegistry from "./remote-session/RemoteSessionRegistry.js";
import RemoteSignalingBridge from "./remote-session/RemoteSignalingBridge.js";

/**
 * The worker's ICE servers, from the portal's `turnServer` only (appmage-mesh-network.md
 * P4-TURN-2): every edge's TURN (`urls`) and STUN (`stun`). Nothing else, no default.
 */
export function iceServersFromTurn(turnServer) {
  if (!turnServer || typeof turnServer !== "object") return [];
  const urls = Array.isArray(turnServer.urls) ? turnServer.urls.map(String).filter(u => /^turns?:/.test(u)) : [];
  const stun = Array.isArray(turnServer.stun) ? turnServer.stun.map(String).filter(u => u.startsWith("stun:")) : [];
  return [
    ...(stun.length ? [{ urls: stun }] : []),
    ...(urls.length ? [{ urls, username: turnServer.username, credential: turnServer.credential }] : [])
  ];
}

/** The kinds of remote session this computer can open. */
export const SESSION_MODES = ["shadow", "virtual", "vm", "spice", "input"];

/**
 * The kind of session a request asks for; a request that names none gets a private desktop.
 * A kind this version doesn't know is refused: opening some other session instead would show
 * (or start) a desktop nobody asked for.
 */
export function sessionMode(request = {}) {
  const mode = request?.mode ?? "virtual";
  if (SESSION_MODES.includes(mode)) return mode;
  throw Object.assign(new Error("This computer does not support that kind of remote session."), { code: "REMOTE_SESSION_MODE_UNSUPPORTED" });
}

/**
 * RemoteSessionService
 *
 * Unprivileged Bun control plane for AppMage-native remote desktop sessions.
 * It owns policy/state/signaling and delegates privileged lifecycle to rootd.
 */
/** Why Root1 refused a shared screen (appmage_dbus_server/remote_state.py): its error name -> the code viewers get. */
const SCREEN_REFUSALS = Object.freeze({
  SomeoneElseAtScreen: "SOMEONE_ELSE_AT_SCREEN",
  NotAtScreen: "NOT_AT_SCREEN",
  NoScreen: "NO_SCREEN",
  ScreenUserRequired: "SCREEN_USER_REQUIRED",
  ScreenUnknown: "SCREEN_UNKNOWN",
});

/** The portal hears from this computer every 10 s; who is signed in must not hold that up. */
const WHO_DEADLINE_MS = 3000;

export default class RemoteSessionService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.uid = Number(config.uid ?? (typeof process.getuid === "function" ? process.getuid() : 1000));
    // uid range: the live session is not shared or watched from outside
    this.disabled = this.uid < 1000 && config.allowSystemUser !== true;
    // uid range: system services keep theirs under /run/appmage
    const registryDir = config.registryDir || (this.uid < 1000
      ? "/run/appmage/machine-agent/remote-session-registry"
      : `/run/user/${this.uid}/appmage/remote-session-registry`);
    this.registry = config.registry || new RemoteSessionRegistry({ rootDir: registryDir });
    this.root = config.rootClient || new RemoteRootClient(config);
    this.whoDeadlineMs = config.whoDeadlineMs || WHO_DEADLINE_MS;
    this.signaling = config.signalingBridge || new RemoteSignalingBridge(config);
  }

  async initialize() {
    await super.initialize();
    if (this.disabled) {
      this.log.info(`RemoteSessionService: disabled for system uid=${this.uid}`);
      return;
    }
    await this.registry.initialize();
    this.log.info(`RemoteSessionService: ready uid=${this.uid}`);
  }

  async requestSession(request = {}) {
    this._assertEnabled();
    const sessionId = String(request.sessionId || "").trim();
    if (!sessionId) throw new Error("sessionId is required");
    // The id names folders and units: a plain name, as Root1 takes it (remote_state.py).
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(sessionId)) throw new Error("Invalid remote session id");
    const mode = sessionMode(request);

    const existing = this.registry.get(sessionId);
    if (existing && existing.state !== "closed") return existing.rootResult || existing;

    const displayTarget = RemoteDisplayTarget.normalize(request.displayTarget || request.display || {});

    if (mode === "vm" || mode === "spice") {
      return this._requestVmSession(request, displayTarget);
    }

    const descriptor = {
      sessionId,
      mode,
      username: request.username || request.targetUsername || null,
      // Root1 reads who is at the screen itself; this only says that the login screen may be shown.
      ...(request.mode === "shadow" && request.allowLoginScreen === true ? { allowLoginScreen: true } : {}),
      displayTarget,
      policy: {
        audioOutput: request.policy?.audioOutput ?? request.audio?.output ?? true,
        microphone: request.policy?.microphone ?? request.audio?.input ?? true,
        clipboard: request.policy?.clipboard ?? true,
        persistent: request.policy?.persistent ?? true
      },
      agentManagerUrl: request.agentManagerUrl || null,
      signalingToken: request.signalingToken || null,
      turnServer: request.turnServer || null,
      createdAt: new Date().toISOString()
    };

    await this.registry.upsert({
      sessionId,
      state: "rootd-creating",
      mode: descriptor.mode,
      username: descriptor.username,
      allowLoginScreen: descriptor.allowLoginScreen === true,
      displayTarget,
      policy: descriptor.policy,
      createdAt: descriptor.createdAt
    });

    let rootResult;
    try {
      rootResult = await this.root.create(descriptor);
    } catch (error) {
      // Refused: there is no such session to list or to ask for again.
      await this.registry.patch(sessionId, { state: "closed" });
      // The reason as a code: the viewer has the words for it, in its person's language.
      const code = SCREEN_REFUSALS[String(error?.type || error?.name || "").replace(/^org\.appmage\.Root1\.Error\./u, "")];
      throw code ? Object.assign(new Error(error.text || error.message), { code }) : error;
    }
    const session = await this.registry.patch(sessionId, {
      state: rootResult?.state || "session-starting",
      rootResult,
      workerSocket: rootResult?.workerSocket || `/run/appmage/remote-sessions/${sessionId}/worker.sock`,
      descriptorPath: rootResult?.descriptorPath || `/run/appmage/remote-sessions/${sessionId}/descriptor.json`,
      sessionUnit: rootResult?.sessionUnit || null,
      mediaUnit: rootResult?.mediaUnit || null
    });

    return {
      ok: true,
      sessionId,
      mode: session.mode,
      displayTarget: session.displayTarget,
      signaling: "agent-manager-websocket",
      state: session.state
    };
  }

  /** ContainerDesktops: a trial's container streams its own desktop. */
  async _containerDesktops() {
    return (await this.appServer.getService?.("CommandExecutionService"))?.containerDesktops ?? null;
  }

  /** A trial's container: the same session for the portal as a virtual machine's screen, but opened in the guest. */
  async _requestContainerSession(request, displayTarget, desktops) {
    const { sessionId, vmName } = request;
    if (!request.agentManagerUrl) throw new Error("A remote session needs the address of its relay");
    const state = await desktops.open(vmName, { ...request, displayTarget, policy: { audioOutput: true, microphone: true, clipboard: true, persistent: true } });
    await this.registry.upsert({
      sessionId, state, mode: "vm", container: true, username: vmName,
      // For a guest that started again: its desktop is opened anew, for this session only.
      vmRequest: { vmName, agentManagerUrl: request.agentManagerUrl, signalingToken: request.signalingToken || "", turnServer: request.turnServer || null },
      displayTarget, policy: request.policy || {}, createdAt: new Date().toISOString()
    });
    return { ok: true, sessionId, mode: "vm", displayTarget, signaling: "agent-manager-websocket", state };
  }

  async _reconnectContainerSession(session, request) {
    const { sessionId, username: name, vmRequest } = session;
    const desktops = await this._containerDesktops();
    const news = { signalingToken: request.signalingToken || vmRequest.signalingToken, turnServer: request.turnServer ?? vmRequest.turnServer };
    let state;
    try { state = await desktops.reconnect(name, { sessionId, ...news }); } catch (error) {
      if (error.code !== "NOT_FOUND") throw error;
      state = await desktops.open(name, { sessionId, ...vmRequest, ...news, displayTarget: session.displayTarget || {} });
    }
    await this.registry.patch(sessionId, { state, vmRequest: { ...vmRequest, ...news } });
    return { ok: true, sessionId, state, mode: "vm" };
  }

  async _requestVmSession(request, displayTarget) {
    const sessionId = String(request.sessionId || "").trim();
    const vmName = request.vmName || request.targetUsername || "appmage-gui-vm";
    // The name becomes a path under /run/incus: only a plain Incus instance name, never "../x".
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(String(vmName)) || String(vmName).includes("..")) {
      throw new Error("Invalid virtual machine name");
    }
    const desktops = await this._containerDesktops();
    if (await desktops?.isContainer(vmName)) return this._requestContainerSession({ ...request, sessionId, vmName }, displayTarget, desktops);
    const spiceSocket = `/run/incus/${vmName}/qemu.spice`;

    if (!request.agentManagerUrl) throw new Error("A remote session needs the address of its relay");
    const signalingBase = request.agentManagerUrl.replace(/^http/, "ws");
    const signalingUrl = `${signalingBase}/agent/remote-worker/${sessionId}`;
    const signalingToken = request.signalingToken || "";

    const iceServers = iceServersFromTurn(request.turnServer);

    this.log.info(`Requesting VM stream session ${sessionId} for ${vmName} via streamd spice socket ${spiceSocket}`);

    const streamdResult = await this._sendStreamdControl("StreamControl:CreateSession", {
      sessionId,
      signalingUrl,
      signalingToken,
      sourceType: "spice",
      sourceConfig: { spiceSocket },
      displayTarget,
      iceServers,
      requestedCapabilities: {
        video: true,
        audioOut: true,
        audioIn: true,
        keyboard: true,
        pointer: true,
        clipboard: true,
        cursor: true,
        dynamicResize: true,
        multiMonitor: false
      }
    });

    const session = await this.registry.upsert({
      sessionId,
      state: streamdResult?.state || "ready",
      mode: "vm",
      username: vmName,
      // Kept so a reconnect can recreate the stream if the shared daemon lost it.
      vmRequest: {
        vmName,
        agentManagerUrl: request.agentManagerUrl || null,
        signalingToken,
        turnServer: request.turnServer || null
      },
      displayTarget,
      policy: request.policy || {},
      createdAt: new Date().toISOString()
    });

    return {
      ok: true,
      sessionId,
      mode: "vm",
      displayTarget,
      signaling: "agent-manager-websocket",
      state: session.state
    };
  }

  async _sendStreamdControl(method, params = {}) {
    const net = await import("node:net");
    return new Promise((resolve, reject) => {
      const socket = net.createConnection("/run/appmage/streamd/streamd.sock", () => {
        const payload = JSON.stringify({ id: Date.now(), method, params }) + "\n";
        socket.write(payload);
      });

      let buf = "";
      socket.on("data", chunk => {
        buf += chunk.toString("utf8");
        if (buf.includes("\n")) {
          try {
            const parsed = JSON.parse(buf.trim());
            socket.end();
            if (parsed.error) {
              reject(new Error(parsed.error.message || parsed.error));
            } else {
              resolve(parsed.data);
            }
          } catch (e) {
            socket.end();
            reject(e);
          }
        }
      });

      socket.on("error", err => reject(err));
      setTimeout(() => {
        socket.destroy();
        reject(new Error(`StreamControl timeout on ${method}`));
      }, 10_000);
    });
  }

  async resizeSession(sessionId, displayTargetInput = {}) {
    this._assertEnabled();
    const session = this.registry.get(sessionId);
    if (!session) throw new Error("Remote session not found");
    const displayTarget = RemoteDisplayTarget.normalize(displayTargetInput);

    if (session.mode === "vm" || session.mode === "spice") {
      if (session.container) await (await this._containerDesktops()).resize(session.username, { sessionId, displayTarget });
      else try {
        await this._sendStreamdControl("StreamControl:UpdateSession", {
          sessionId,
          displayTarget: {
            width: displayTarget.width || 1280,
            height: displayTarget.height || 720,
            dpr: displayTarget.dpr || 1.0
          }
        });
      } catch (err) {
        this.log.warn(`StreamControl:UpdateSession failed: ${err.message}`);
      }
      await this.registry.patch(sessionId, { displayTarget });
      return { ok: true, sessionId, displayTarget, resizeClassChanged: false };
    }

    const resizeClassChanged = RemoteDisplayTarget.resizeClassChanged(session.displayTarget, displayTarget);
    const rootResult = await this.root.resize(sessionId, displayTarget);
    await this.registry.patch(sessionId, { displayTarget, rootResult, resizeClassChanged });
    return { ok: true, sessionId, displayTarget, resizeClassChanged };
  }

  /**
   * @param {object|string} payload  the portal's command, or the session's id
   * @param {boolean} [options.desktopAllowed]  this computer's own yes to a viewer of a session that may show the login
   *   screen (DeviceDesktopGate); never taken from the command
   */
  async reconnectSession(payload, { desktopAllowed = false } = {}) {
    this._assertEnabled();
    const sessionId = typeof payload === "object" ? payload?.sessionId : payload;
    let session = this.registry.get(sessionId);
    // Root1 rejoins a running worker when the manager says its signaling link is up, and writes
    // the fresh signaling token for a worker it has to restart (2026-12-04).
    const request = { sessionId };
    if (typeof payload === "object" && payload) {
      if (typeof payload.signalingToken === "string" && payload.signalingToken) request.signalingToken = payload.signalingToken;
      if (payload.turnServer && typeof payload.turnServer === "object" && !Array.isArray(payload.turnServer)) {
        request.turnServer = payload.turnServer;
      }
      if (payload.rejoin === true) request.rejoin = true;
    }
    if (desktopAllowed === true) request.desktopAllowed = true;
    if (session?.mode === "vm" || session?.mode === "spice") return this._reconnectVmSession(session, request);
    const started = Date.now();
    const rootResult = await this.root.reconnect(Object.keys(request).length > 1 ? request : sessionId);
    // One line per hop with its duration (2026-12-04): a 24 s gap could only be placed by elimination.
    this.log.info(`Remote session ${sessionId} reconnect: ${rootResult?.state || "media-restarting"} in ${Date.now() - started} ms`);
    if (!session) {
      session = {
        sessionId,
        mode: rootResult?.mode || "virtual",
        state: rootResult?.state || "media-restarting"
      };
      await this.registry.upsert(session);
    } else {
      await this.registry.patch(sessionId, { rootResult, state: rootResult?.state || "media-restarting" });
    }
    return {
      ok: true,
      sessionId,
      state: rootResult?.state || "media-restarting",
      loginState: rootResult?.loginState,
      username: rootResult?.username,
      mode: rootResult?.mode
    };
  }

  /**
   * VM consoles live in the shared streamd daemon, not in a Root1 unit: asking Root1 answered
   * "not found" and the manager ended the session (2026-12-04, review M2). A stream the daemon
   * still runs is rejoined (it replaces its webrtcbin for the new peer); one that failed (its
   * relay link dropped) or is gone (daemon restart) is recreated from the original request.
   */
  async _reconnectVmSession(session, request) {
    if (session.container) return this._reconnectContainerSession(session, request);
    const { sessionId } = session;
    const started = Date.now();
    let details = null;
    try {
      details = await this._sendStreamdControl("StreamControl:GetSession", { sessionId });
    } catch {
      details = null;
    }
    const live = Boolean(details) && !["failed", "closed", "closing"].includes(String(details.state || ""));
    let state;
    if (live && request.rejoin === true) {
      state = "media-rejoined";
    } else {
      if (!session.vmRequest) throw new Error("Remote session not found");
      if (details) {
        await this._sendStreamdControl("StreamControl:CloseSession", { sessionId, reason: "Recreated on reconnect" }).catch(() => {});
      }
      await this._requestVmSession({
        ...session.vmRequest,
        sessionId,
        turnServer: request.turnServer ?? session.vmRequest.turnServer,
        signalingToken: request.signalingToken || session.vmRequest.signalingToken
      }, session.displayTarget || {});
      state = "media-restarting";
    }
    await this.registry.patch(sessionId, { state });
    this.log.info(`Remote session ${sessionId} reconnect: ${state} in ${Date.now() - started} ms (VM)`);
    return { ok: true, sessionId, state, mode: "vm" };
  }

  async handleSignal(sessionId, signal) {
    this._assertEnabled();
    const session = this.registry.get(sessionId);
    if (!session) throw new Error("Remote session not found");
    await this.signaling.sendToWorker(session, { type: "signal", sessionId, signal });
    return { ok: true };
  }

  async handleWorkerSignal(sessionId, signal) {
    this._assertEnabled();
    const agent = await this._agentConnectionService();
    if (!agent?.sendRemoteSessionSignal) {
      throw new Error("Agent connection service cannot send remote session signals");
    }
    agent.sendRemoteSessionSignal(sessionId, signal);
    return { ok: true };
  }

  /**
   * A session that shows this computer and could not be ended stays listed, and the failure is thrown: somebody may
   * still be watching, so nobody is told that it is closed, and the caller can try again. A console of a virtual
   * machine is forgotten either way (its viewer has gone), except with `keepOnFailure`.
   */
  async closeSession(sessionId, { keepOnFailure = false } = {}) {
    if (this.disabled) return { ok: true, message: "Remote sessions disabled for system user" };
    const session = this.registry.get(sessionId);
    if (!session) return { ok: true, message: "Session not found" };
    if (session.mode === "vm" || session.mode === "spice") {
      try {
        if (session.container) await (await this._containerDesktops()).close(session.username, { sessionId });
        else await this._sendStreamdControl("StreamControl:CloseSession", { sessionId, reason: "Session closed by user" });
      } catch (err) {
        this.log.warn(`RemoteSessionService: closing the screen of a machine failed sid=${sessionId}: ${err.message}`);
        // A container streams by itself until it is told or removed: its session stays listed, so it is told again.
        if (keepOnFailure || session.container) throw err;
      }
    } else {
      try {
        await this.root.close(sessionId);
      } catch (err) {
        this.log.warn(`RemoteSessionService: root close failed sid=${sessionId}: ${err.message}`);
        throw err;
      }
    }
    await this.registry.patch(sessionId, { state: "closed", closedAt: new Date().toISOString() });
    await this.registry.remove(sessionId);
    return { ok: true };
  }

  /** Root1 is done with a session that ended by itself (input-only) or was ended at the computer. */
  async forgetEnded() {
    for (const s of this.disabled ? [] : this.registry.list()) {
      if (!s.descriptorPath) continue;
      const gone = await stat(s.descriptorPath).then(() => false, (error) => error.code === "ENOENT");
      if (gone) await this.registry.remove(s.sessionId);
    }
  }

  listActive() {
    if (this.disabled) return [];
    return this.registry.list()
      .filter(s => s.state !== "closed")
      .map(s => ({
        sessionId: s.sessionId,
        mode: s.mode,
        username: s.username,
        state: s.state,
        displayTarget: s.displayTarget,
        startedAt: s.createdAt || s.updatedAt
      }));
  }

  /**
   * One remote session as Root1 knows it, or null when there is none: {mode, username, allowLoginScreen, desktop},
   * for a virtual machine's screen {mode, vmName, desktop}.
   * `username` is whose desktop it shows: for a shared screen the one asked for, for a private desktop whoever is
   * signed in there (null at its login screen). `desktop` is what DeviceDesktopGate keeps. Throws when Root1 can't say.
   */
  async about(sessionId) {
    const own = this.registry.get(sessionId);
    if (own && (own.mode === "vm" || own.mode === "spice")) return own.state === "closed" ? null : { mode: own.mode, vmName: own.username || null, desktop: own.desktop || null };
    const answer = await withDeadline(this.root.list(), this.whoDeadlineMs, "remote session list");
    if (!Array.isArray(answer?.sessions)) throw new Error("The list of remote sessions could not be read.");
    const session = answer.sessions.find((s) => s.sessionId === sessionId);
    if (!session) return null;
    return { mode: session.mode, username: (session.mode === "virtual" ? session.username : own?.username || session.username) || null,
      allowLoginScreen: own?.allowLoginScreen === true, desktop: own?.desktop || null };
  }

  /** The person who signed in at the shared login screen said yes: Root1 lets the session go on to their desktop. */
  async showDesktop(sessionId) { await this.root.reconnect({ sessionId, rejoin: true, desktopAllowed: true }); }

  /** Kept across a restart of this process, with the session's own record. */
  async remember(sessionId, desktop) { await this.registry.patch(sessionId, { desktop }); }

  /**
   * The live sessions as the portal gets them (heartbeat, get-status), with what Root1 knows of them. A private
   * desktop's `username` is the person signed in there: the request may have named nobody (its login screen asks); it
   * is absent while nobody is signed in, and when Root1 can't say. `viewer` ("yes" | "no") says whether somebody
   * watches now; absent when that is not known.
   */
  async listForPortal() {
    const sessions = this.listActive();
    if (!sessions.length) return sessions;
    const answer = await withDeadline(this.root.list(), this.whoDeadlineMs, "remote session list").catch((err) => {
      this.log.warn(`RemoteSessionService: what the remote sessions do now is unknown: ${err.message}`);
      return null;
    });
    const known = new Map((answer?.sessions || []).map((s) => [s.sessionId, s]));
    return sessions.map(({ username, ...session }) => {
      const root = known.get(session.sessionId);
      const who = session.mode === "virtual" ? root?.username : username;
      return {
        ...session,
        ...(session.mode !== "virtual" || who ? { username: who } : {}),
        ...(root?.viewer ? { viewer: root.viewer } : {}),
      };
    });
  }

  async _agentConnectionService() {
    const maybe = this.appServer.getService?.("AgentConnectionService");
    return maybe && typeof maybe.then === "function" ? maybe : Promise.resolve(maybe);
  }

  _assertEnabled() {
    if (this.disabled) {
      throw new Error(`Remote sessions are unavailable for system uid=${this.uid}`);
    }
  }

  /** The process is stopping (an update, a restart, a crash). Live sessions are NOT closed: their
   * media workers are separate systemd units that keep streaming, and the registry (kept across
   * restarts, RuntimeDirectoryPreserve=yes) lets the next instance adopt them. Closing them here
   * cut off every viewer on each agent restart and left them in a reconnect loop (2026-12-04).
   * Ending a session is an explicit act: closeSession (the viewer, OSPortal, detach). */
  async destroy() {
    const live = this.listActive().length;
    if (live) this.log.info(`RemoteSessionService: keeping ${live} live session(s) for the next agent instance`);
    await super.destroy();
  }
}
