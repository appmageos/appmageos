import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { CompositorSession } from "../helpers/compositor-session.js";
import { workspaceOutput } from "../../client/core/MonitorWorkspaces.js";
import { askWindowBridge } from "../desktop/WindowBridge.js";

const MAX_FRAME = 4 * 1024 * 1024;

function encodeFrame(value) {
  const payload = Buffer.from(JSON.stringify(value));
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

// The compositor reads these as whole numbers and refuses anything else; a scaled screen gives fractions.
const WHOLE = ["id", "x", "y", "width", "height", "margin", "ttlMs"];
const SHARES = ["x", "y", "width", "height"]; // of the screen, when `relative`

/** The request of one of our compositor methods with whole pixels. Throws on what is no number: a fault of the caller. */
export function wholeNumbers(data = {}) {
  const result = { ...data };
  for (const key of WHOLE) {
    const value = result[key];
    if (value === undefined || (result.relative === true && SHARES.includes(key))) continue;
    if (!Number.isFinite(value) || Math.abs(value) >= 2 ** 31 || (key === "id" && !Number.isInteger(value))) {
      throw new TypeError(`${key} must be a whole number for the compositor`);
    }
    result[key] = Math.round(value);
  }
  return result;
}

/** Sole trusted Wayfire IPC client for the AppMage desktop runtime. */
export default class AppMageCompositorService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.socketPath = config.socketPath || process.env.WAYFIRE_SOCKET || null;
    this.state = null;
    this.subscription = null;
    this.reconnectTimer = null;
    this.destroyed = false;
  }

  async initialize() {
    await super.initialize();
    this.socketPath ||= await this.resolveSocketPath();
    // The session server can start before Wayfire creates its socket (login,
    // or a service restart while the greeter is up). Returning here left the
    // service with no window state for the whole session: Home failed with
    // VERIFICATION_FAILED and minimise/raise did nothing. subscribe() retries
    // until the socket exists and refreshes the state when it connects.
    if (!this.socketPath) this.log.info("AppMageCompositorService: waiting for the Wayfire IPC socket");
    this.subscribe();
  }

  async resolveSocketPath() {
    const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
    const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
    try {
      const candidates = (await fs.promises.readdir(runtimeDir))
        .filter(name => /^wayfire-.*\.socket$/.test(name))
        .map(name => path.join(runtimeDir, name));
      const withTimes = await Promise.all(candidates.map(async (file) => ({ file, at: (await fs.promises.stat(file)).mtimeMs })));
      return withTimes.sort((a, b) => b.at - a.at)[0]?.file || null;
    } catch {
      return null;
    }
  }

  async ensureSocketPath() {
    if (this.socketPath && fs.existsSync(this.socketPath)) return this.socketPath;
    this.socketPath = await this.resolveSocketPath();
    return this.socketPath;
  }

  async call(method, data = {}) {
    const answer = await this._ask(method, method.startsWith("appmage/") ? wholeNumbers(data) : data);
    // Under an open menu the window has no keyboard yet: the shell must know, or it gives the keys back to the desktop (desktop_keys.rs).
    if (method === "appmage/focus-view" && answer?.focused) await this._tellRaised();
    return answer;
  }

  async _tellRaised() {
    await askWindowBridge("/raised", { body: {} }).catch((error) => this.log.debug("The shell was not told about the raised window", { error: error?.message }));
  }

  async _ask(method, data) {
    const socketPath = await this.ensureSocketPath();
    if (!socketPath) throw new Error("Wayfire IPC socket is unavailable");
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ path: socketPath });
      let buffer = Buffer.alloc(0);
      const timeout = setTimeout(() => socket.destroy(new Error(`Wayfire IPC timed out: ${method}`)), 5000);
      socket.once("connect", () => socket.write(encodeFrame({ method, data })));
      socket.on("data", chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length < 4) return;
        const length = buffer.readUInt32LE(0);
        if (length > MAX_FRAME) return socket.destroy(new Error("Wayfire IPC frame is too large"));
        if (buffer.length < length + 4) return;
        clearTimeout(timeout);
        // Close fully, never half-close. Wayfire's ipc plugin (0.11.0,
        // client_t::handle_fd_incoming) only drops a client on HANGUP and
        // never reads EOF when FIONREAD is 0, so a half-closed peer (end())
        // stays level-triggered readable and spins the compositor at 100%
        // CPU. destroy() closes the fd, which raises HANGUP.
        socket.destroy();
        try { resolve(JSON.parse(buffer.subarray(4, length + 4).toString("utf8"))); }
        catch (error) { reject(error); }
      });
      socket.once("error", error => {
        clearTimeout(timeout);
        if (error?.code === "ENOENT" && this.socketPath === socketPath) this.socketPath = null;
        reject(error);
      });
      socket.once("close", () => clearTimeout(timeout));
    });
  }

  /**
   * Reads the compositor's state and broadcasts it. One read at a time: each read is its own IPC
   * connection, and the compositor may answer two of them in either order, so overlapping reads could leave an
   * older state applied last (the panel's workspace switcher showing the desktop before the last switch). A
   * refresh asked for while one is in flight runs once more after it, so the last state applied is always read
   * after the last event.
   */
  refresh() {
    if (this._refreshing) {
      this._refreshAgain ||= this._refreshing.then(() => {
        this._refreshAgain = null;
        return this.refresh();
      }, () => {
        this._refreshAgain = null;
        return this.refresh();
      });
      return this._refreshAgain;
    }
    this._refreshing = (async () => {
      try {
        const state = await this.call("appmage/get-state");
        if (state?.error) throw new Error(state.error);
        this.state = state;
        this.emitState("snapshot");
        return state;
      } finally {
        this._refreshing = null;
      }
    })();
    return this._refreshing;
  }

  getState() {
    return this.state;
  }

  /**
   * The keyboard layouts of the session as the compositor has them, or null when it cannot say (a
   * compositor from before an update, or none). REQUEST changes the active one first:
   * { index } | { next: true } | { latin: true }.
   */
  async keyboard(request = null) {
    const state = await (request ? this.call("appmage/set-keyboard-layout", request) : this.call("appmage/keyboard-state"));
    return Array.isArray(state?.layouts) ? state : null;
  }

  /** Other layouts until this compositor ends: the login screen, which has no configuration of its own. */
  async configureKeyboard({ layout, variant, options }) {
    const result = await this.call("appmage/keyboard-configure", { layout, variant, options });
    if (result?.error) throw Object.assign(new Error("The keyboard layout could not be used."), { code: "KEYBOARD_LAYOUT_UNKNOWN" });
  }

  currentTarget(output = null) {
    const targets = this.state?.targets || [];
    // Without a named output: the active one's (state.activeOutput), not whichever output is listed first.
    return targets.find(target => target.current && (!output || target.output === output) && (output || !this.state?.activeOutput || target.output === this.state.activeOutput))
      || targets.find(target => target.current && (!output || target.output === output))
      || targets.find(target => target.current)
      || null;
  }

  /** instant: no slide animation (the overview switches behind itself on every move). */
  async setWorkspace(x, y, output = null, { instant = false } = {}) {
    const result = await this.call("appmage/set-workspace", { x, y, ...(output ? { output } : {}), ...(instant ? { instant: true } : {}) });
    if (result?.error) throw new Error(result.error);
    await this.refresh();
    return result;
  }

  async switchRelative(dx, dy) {
    if (!this.state) await this.refresh();
    const current = this.currentTarget(workspaceOutput(this.state) || null);
    if (!current) throw new Error("No active workspace");
    const x = Math.max(0, Math.min(current.gridWidth - 1, current.workspaceX + dx));
    const y = Math.max(0, Math.min(current.gridHeight - 1, current.workspaceY + dy));
    return this.setWorkspace(x, y, current.output);
  }

  async configureWorkspaces(width, height, output = null) {
    const result = await this.call("appmage/configure-workspaces", {
      width, height, ...(output ? { output } : {})
    });
    if (result?.error) throw new Error(result.error);
    await this.refresh();
    return result;
  }

  /** How the workspaces of several monitors belong together, and which monitor is the main one. */
  async setWorkspaceMode(mode, main = "") {
    const result = await this.call("appmage/workspace-mode", { mode, main });
    if (result?.error) throw new Error(result.error);
    await this.refresh();
  }

  /** The long-lived connection that owns this session's mirrors. */
  session() {
    if (!this._session) {
      this._session = new CompositorSession({ resolveSocketPath: () => this.ensureSocketPath(), log: this.log });
      this.mirrors = new Map();
      this._session.on("closed", () => {
        // The compositor removed every mirror with the connection; owners must set them again.
        const lost = [...this.mirrors.keys()];
        this.mirrors.clear();
        if (lost.length) this.appServer.io?.emit("compositor-mirrors-reset", { ids: lost });
      });
    }
    return this._session;
  }

  /** Mapped views with their compositor ids, geometry, workspace and state (`appmage/list-views`). */
  async listViews() {
    const result = await this.call("appmage/list-views");
    if (result?.error) throw new Error(result.error);
    return result?.views || [];
  }

  /**
   * Shows a live, input-transparent copy of a window (`view`) or workspace (`workspace: {x, y}`; with
   * `windowsOnly`, only that workspace's windows over transparency) inside `rect`
   * (output-local logical pixels) above everything on that output. Zero-copy: the compositor renders it straight
   * into the frame. Setting an existing id moves or retargets it.
   */
  /**
   * A mark taken when a mirror request starts. A clear of its id after the mark wins over the request: a request
   * still on its way when its overview closed would otherwise leave a picture on screen nobody removes.
   */
  mirrorTicket() {
    return this._mirrorOps || 0;
  }

  clearedSince(ticket, id) {
    return (this._mirrorClears || []).some(clear => clear.ticket > ticket && id.startsWith(clear.prefix));
  }

  async setMirror({ id, view, workspace, output, rect, fps, opacity, background, padding, windowsOnly, desktop, ticket }) {
    if (ticket !== undefined && this.clearedSince(ticket, id)) return { error: "cleared while it was being set" };
    const result = await this.session().request("appmage/mirror-set", {
      id, rect, ...(view !== undefined ? { view } : {}), ...(workspace ? { workspace } : {}),
      ...(workspace && windowsOnly ? { windowsOnly: true } : {}),
      ...(workspace && desktop && !windowsOnly ? { desktop: true } : {}),
      ...(output ? { output } : {}), ...(fps ? { fps } : {}), ...(opacity !== undefined ? { opacity } : {}),
      ...(background ? { background } : {}), ...(padding !== undefined ? { padding } : {})
    });
    if (result?.error) return result;
    this.mirrors.set(id, { view, workspace, output });
    if (ticket !== undefined && this.clearedSince(ticket, id)) {
      await this.removeMirror(id).catch(() => null);
      return { error: "cleared while it was being set" };
    }
    return result;
  }

  async removeMirror(id) {
    this.mirrors?.delete(id);
    if (!this._session?.connected) return { result: "ok", id };
    return this._session.request("appmage/mirror-remove", { id });
  }

  /** Removes this session's mirrors whose id starts with `prefix` (all of them without one). */
  async clearMirrors(prefix = "") {
    this._mirrorOps = (this._mirrorOps || 0) + 1;
    this._mirrorClears = [...(this._mirrorClears || []).slice(-31), { prefix, ticket: this._mirrorOps }];
    const ids = [...(this.mirrors?.keys() || [])].filter(id => id.startsWith(prefix));
    await Promise.all(ids.map(id => this.removeMirror(id).catch(() => null)));
    return { removed: ids.length };
  }

  toggleExpo() {
    return this.call("appmage/toggle-expo");
  }

  async subscribe() {
    if (this.destroyed || this.subscription) return;
    const socketPath = await this.ensureSocketPath();
    if (!socketPath) {
      this.scheduleReconnect();
      return;
    }
    const socket = net.createConnection({ path: socketPath });
    this.subscription = socket;
    let buffer = Buffer.alloc(0);
    socket.once("connect", () => {
      socket.write(encodeFrame({ method: "appmage/subscribe", data: {} }));
      this.refresh().catch(error => this.log.warn(`Compositor state refresh failed: ${error.message}`));
      // A compositor that just started knows neither the choice nor the main monitor.
      Promise.resolve(this.appServer?.getService?.("OSConfigurationService")).then(config => config?.applyWorkspaceMode?.())
        .catch(error => this.log.warn("The workspaces of several monitors were not set", { error: error?.message }));
    });
    socket.on("data", chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const length = buffer.readUInt32LE(0);
        if (length > MAX_FRAME) return socket.destroy(new Error("Wayfire IPC frame is too large"));
        if (buffer.length < length + 4) return;
        const payload = buffer.subarray(4, length + 4);
        buffer = buffer.subarray(length + 4);
        try { this.handleEvent(JSON.parse(payload.toString("utf8"))); }
        catch (error) { this.log.warn(`Invalid compositor event: ${error.message}`); }
      }
    });
    socket.on("error", error => {
      if (error?.code === "ENOENT" && this.socketPath === socketPath) this.socketPath = null;
      this.log.warn(`Compositor subscription failed: ${error.message}`);
    });
    socket.on("close", () => {
      if (this.subscription === socket) this.subscription = null;
      this.scheduleReconnect();
    });
  }

  scheduleReconnect() {
    if (this.destroyed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.subscribe().catch(error => this.log.warn(`Compositor reconnect failed: ${error.message}`));
    }, 1000);
  }

  handleEvent(event) {
    if (!event?.event) {
      if (Array.isArray(event?.targets)) this.state = event;
      return;
    }
    if (event.event === "appmage/keyboard-layout#") {
      // The switch key, a click on an indicator, or other layouts in the settings. Pages read it in their language.
      this.appServer.io?.emit("keyboard-layout-changed", { index: event.index, count: event.layouts?.length || 0 });
      return;
    }
    this.refresh().catch(error => this.log.warn(`Compositor refresh failed: ${error.message}`));
  }

  emitState(reason) {
    this.appServer.io?.emit("compositor-state-changed", { reason, state: this.state });
    const current = this.currentTarget();
    if (current) this.appServer.io?.emit("workspace-changed", { current, state: this.state });
  }

  async destroy() {
    this.destroyed = true;
    clearTimeout(this.reconnectTimer);
    this.subscription?.destroy();
    this.subscription = null;
    this._session?.close();
    await super.destroy();
  }
}
