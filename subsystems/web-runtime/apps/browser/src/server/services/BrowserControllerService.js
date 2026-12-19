import { nativeBrowserWindow, stillOwnsBrowserWindow } from "../BrowserWindowIdentity.js";
import { recentTabIds } from "../../client/BrowserTabLifecycle.js";
import { access } from "node:fs/promises";
import { randomUUID } from "crypto";
import { BaseService } from "@appmage/app-sdk/server";

const USEFUL_GRAPHICS_BYTES = 30 * 1024 * 1024;

export default class BrowserControllerService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.clients = new Map();
    this.pending = new Map();
    this.lastPressureDiscardAt = 0;
    this._connections = new Map();
    this._automationEnabled = false;
    // RPCs may instantiate this service immediately before launching a
    // browser. Attach synchronously when Socket.IO is already ready so the
    // new window cannot win a registration race.
    this.setup();
  }

  async isDevelopmentImage() {
    return access("/usr/lib/appmage/development-mode").then(() => true, () => false);
  }

  async initialize() {
    this._automationEnabled = true;
    if (this._destroyed) return;
    this.pressureHandler = snapshot => this.handleMemoryPressure(snapshot);
    this.appServer.getEventManager?.().local?.on?.("memory-pressure", this.pressureHandler);
    this.pressure = await Promise.resolve(this.appServer.getService?.("MemoryPressureService")).catch(() => null);
    if (this._destroyed) return;
    this._followPages();
    for (const { socket } of this.clients.values()) this._tellPressure(socket);
  }

  /** graphics memory is watched only while there is a hidden page that could be closed */
  _followPages() {
    const closable = [...this.clients.values()].some(client => client.tabs.some(tab => tab.id !== client.activeTabId && !tab.discarded));
    this.pressure?.hasClosablePages?.("browser", closable);
  }

  /** later only changes are sent, so a window that has just opened gets the present state */
  _tellPressure(socket) {
    const now = this.pressure?.current?.();
    if (now) socket.emit("memory-pressure", now);
  }

  handleMemoryPressure(snapshot = {}) {
    if (!['reclaim', 'critical'].includes(snapshot.level)) return false;
    const now = Number(snapshot.timestamp) || Date.now();
    const cooldown = snapshot.level === 'critical' ? 2_000 : 6_000;
    if (now - this.lastPressureDiscardAt < cooldown) return false;
    if (!this.discardOneForPressure(snapshot)) return false;
    this.lastPressureDiscardAt = now;
    return true;
  }

  async destroy() {
    this._destroyed = true;
    clearTimeout(this._setupTimer);
    if (this._connectionHandler) this.appServer.io?.off?.("connection", this._connectionHandler);
    for (const { socket, handlers } of this._connections.values()) for (const [event, handler] of handlers) socket.off?.(event, handler);
    this._connections.clear(); this.clients.clear();
    for (const pending of this.pending.values()) pending.reject(new Error("Browser controller closed before command completion"));
    this.pending.clear();
    if (this.pressureHandler) this.appServer.getEventManager?.().local?.off?.("memory-pressure", this.pressureHandler);
  }

  enabled() {
    return this._automationEnabled;
  }

  setup() {
    if (this._setup || this._destroyed) return;
    if (!this.appServer?.io) {
      this._setupTimer = setTimeout(() => this.setup(), 1000);
      return;
    }
    this._setup = true;
    this._connectionHandler = socket => {
      const handlers = [];
      this._connections.set(socket.id, { socket, handlers });
      const listen = (event, handler) => { socket.on(event, handler); handlers.push([event, handler]); };
      listen("browser-controller:register", payload => this.registerClient(socket, payload));
      listen("browser-controller:update", payload => this.updateClient(socket, payload));
      listen("browser-controller:result", payload => {
        const pending = this.pending.get(payload?.requestId);
        if (pending?.socketId === socket.id) pending.resolve(payload);
      });
      listen("disconnect", () => {
        this.clients.delete(socket.id);
        this._followPages();
        for (const [event, handler] of handlers) socket.off?.(event, handler);
        this._connections.delete(socket.id);
        for (const [requestId, pending] of this.pending) {
          if (pending.socketId !== socket.id) continue;
          pending.reject(new Error("Browser window disconnected while executing the command."));
          this.pending.delete(requestId);
        }
      });
    };
    this.appServer.io.on("connection", this._connectionHandler);
  }

  verifyWindow(id, proof) { return nativeBrowserWindow(id, proof); }
  windowAlive(binding) { return stillOwnsBrowserWindow(binding); }

  async registerClient(socket, payload = {}) {
    const connection = this._connections.get(socket.id);
    const { windowInstanceId: id, controllerProof, ...fields } = payload;
    if (!connection || connection.socket !== socket || !socket.data?.userId || socket.data.trust ||
        !["os-core", "com.appmage.core", "user-session-server", "org.appmage.Browser"].includes(socket.data.appId)) return;
    if (connection.binding) return this.updateClient(socket, payload);
    if (connection.pending) return;
    connection.pending = id;
    connection.snapshot = { windowInstanceId: id, ...fields };
    let marker;
    try { marker = await this.verifyWindow(id, controllerProof); }
    catch { marker = null; }
    connection.pending = null;
    const snapshot = connection.snapshot;
    delete connection.snapshot;
    if (!marker || this._connections.get(socket.id) !== connection ||
        [...this.clients.values()].some(client => client.windowInstanceId === id)) return;
    connection.binding = { ...marker, windowInstanceId: id, socketId: socket.id };
    this.updateClient(socket, snapshot);
    this._tellPressure(socket);
  }

  async ownsWindow(socket, id) {
    const connection = this._connections.get(socket.id);
    const binding = connection?.binding;
    if (!binding || binding.windowInstanceId !== id || binding.socketId !== socket.id ||
        connection.socket.data !== socket.data || !await this.windowAlive(binding)) return false;
    return this._connections.get(socket.id) === connection && this.clients.get(socket.id)?.binding === binding;
  }

  updateClient(socket, payload = {}) {
    const connection = this._connections.get(socket.id);
    const windowInstanceId = payload.windowInstanceId;
    if (!connection || connection.socket !== socket || !windowInstanceId) return;
    if (connection.pending === windowInstanceId) { connection.snapshot = payload; return; }
    if (connection.binding?.windowInstanceId !== windowInstanceId) return;
    this.clients.set(socket.id, {
      socket, binding: connection.binding,
      windowInstanceId,
      profileId: payload.profileId,
      profileName: typeof payload.profileName === "string" ? payload.profileName.slice(0, 80) : null,
      incognito: Boolean(payload.incognito),
      activeTabId: payload.activeTabId || null,
      tabs: Array.isArray(payload.tabs) ? payload.tabs : [],
      updatedAt: Date.now()
    });
    this._followPages();
  }

  assertEnabled() {
    if (!this.enabled()) throw new Error("Browser automation is disabled by the current system policy.");
  }

  listTabs() {
    this.assertEnabled();
    return [...this.clients.values()].flatMap(client => client.tabs.map(tab => ({
      ...tab,
      windowInstanceId: client.windowInstanceId,
      profileId: client.profileId,
      active: client.activeTabId === tab.id,
      incognito: client.incognito
    })));
  }

  profileNames() {
    this.assertEnabled();
    return new Map([...this.clients.values()].filter(c => !c.incognito && c.profileId && c.profileName)
      .map(c => [c.profileId, c.profileName]));
  }

  async focusedWebsiteTab() {
    this.assertEnabled();
    const desktop = await this.appServer.getService("DesktopWindowService");
    const windows = (await desktop.listCompositorWindows()).filter(win =>
      !win.minimized && win.nativeAppId === "org.appmage.Browser" && win.windowInstanceId);
    const tabs = this.listTabs().filter(tab => tab.active && !tab.incognito);
    const ranked = windows.filter(win => tabs.some(tab => tab.windowInstanceId === win.windowInstanceId))
      .map(win => ({ win, at: win.active ? Infinity : desktop.browserFocusTime?.(win) }))
      .filter(row => row.at != null).sort((a, b) => b.at - a.at);
    if (!ranked.length || ranked[0].at === ranked[1]?.at) return null;
    const matches = tabs.filter(tab => tab.windowInstanceId === ranked[0].win.windowInstanceId);
    return matches.length === 1 ? matches[0] : null;
  }

  discardOneForPressure(snapshot = {}) {
    // Match the shared producer's reclaim thresholds without inheriting
    // its hysteresis, swap-only or zram-only triggers.
    const { availableRatio, psi, zram, swapInPagesPerSecond = 0 } = snapshot;
    const threshold = zram?.present && zram.fill < 0.8 && swapInPagesPerSecond < 256 ? 0.12 : 0.20;
    const low = Number.isFinite(availableRatio) && availableRatio >= 0 && availableRatio < threshold;
    const main = low || psi?.some?.avg10 >= 3 || psi?.full?.avg10 >= 2;
    const graphics = ["reclaim", "critical"].includes(snapshot.graphicsLevel) ? snapshot.graphics?.usedBytes : null;
    if (!main && !(graphics > 0)) { this.graphicsClosed = null; return false; }
    if (!main) {
      // Another program may be the one filling graphics memory: two closed tabs that gave back next to
      // nothing are enough, the rest stay until it has been healthy again.
      const last = this.graphicsClosed ||= { useless: 0, usedBytes: null };
      if (last.usedBytes !== null && last.useless < 2) last.useless = last.usedBytes - graphics < USEFUL_GRAPHICS_BYTES ? last.useless + 1 : 0;
      last.usedBytes = null;
      if (last.useless >= 2) {
        if (!last.told) this.log?.info?.("BrowserControllerService: closing tabs doesn't free graphics memory, other programs use it", { usedBytes: graphics });
        last.told = true;
        return false;
      }
    }
    const candidates = [];
    for (const client of this.clients.values()) {
      const recent = recentTabIds(client.tabs, client.activeTabId);
      for (const tab of client.tabs) {
        if (recent.has(tab.id) || tab.pinned || tab.keepActive || tab.discarded || tab.protectedFromDiscard) continue;
        if (tab.retryDiscardAfter > (snapshot.timestamp || Date.now())) continue;
        candidates.push({ client, tab });
      }
    }
    candidates.sort((a, b) => (a.tab.lastActivatedAt || 0) - (b.tab.lastActivatedAt || 0));
    const victim = candidates[0];
    if (!victim) return false;
    if (!main) this.graphicsClosed.usedBytes = graphics;
    victim.client.socket.emit("memory-pressure:discard", {
      tabId: victim.tab.id, generation: snapshot.generation,
      level: snapshot.level, reason: snapshot.reason
    });
    return true;
  }

  findTab(tabId) {
    const matches = [...this.clients.values()].filter(client => client.tabs.some(tab => tab.id === tabId));
    if (!matches.length) throw Object.assign(new Error(`Browser tab is not connected: ${tabId}`), { code: "TARGET_NOT_FOUND" });
    if (matches.length > 1) throw Object.assign(new Error("Browser tab ID is ambiguous"), { code: "AMBIGUOUS_TARGET" });
    return matches[0];
  }

  async command(tabId, action, payload = {}, timeout = 15_000) {
    this.assertEnabled();
    const expected = payload.websiteTarget;
    if (action === "evaluate_js" && !expected && !await this.isDevelopmentImage()) {
      throw new Error("Raw page evaluation requires a development image.");
    }
    const initial = expected && this.findTab(tabId);
    if (expected) {
      const live = await this.focusedWebsiteTab();
      if (!live || live.id !== tabId || live.incognito || live.discarded || live.isLoading || live.sourceUrl ||
          !live.profileId || live.profileId !== expected.profileId || live.windowInstanceId !== expected.windowInstanceId ||
          new URL(live.url).origin !== expected.origin || (expected.origin.startsWith("https:") && !live.secure)) {
        throw new Error("The active website changed.");
      }
      if (!await this.ownsWindow(initial.socket, expected.windowInstanceId)) throw new Error("Browser window ownership expired.");
    }
    const target = this.findTab(tabId);
    if (expected && (target !== initial || target.profileId !== expected.profileId || target.windowInstanceId !== expected.windowInstanceId ||
        target.activeTabId !== tabId || target.incognito)) throw new Error("The active Browser changed.");
    const requestId = randomUUID();
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Browser command '${action}' timed out for tab ${tabId}`));
      }, timeout);
      this.pending.set(requestId, {
        socketId: target.socket.id,
        resolve: result => {
          clearTimeout(timer);
          this.pending.delete(requestId);
          if (result?.ok === false) reject(new Error(result.error?.message || result.error || `Browser command '${action}' failed.`));
          else resolve(result);
        },
        reject: error => {
          clearTimeout(timer);
          reject(error);
        }
      });
      target.socket.emit("browser-controller:command", { requestId, tabId, action, payload });
    });
  }
}
