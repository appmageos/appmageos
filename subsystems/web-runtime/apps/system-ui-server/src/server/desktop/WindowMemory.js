// Where each app's window was last, snapping to the grid, and the apps that
// were open, all from the compositor's own event stream (appmage/subscribe-input: view mapped,
// geometry and unmapped, and pointer buttons). Design:
// project/docs/architecture/design/ui/window-memory-snapping-and-app-state.md
//
// - Last place: per app, a rectangle relative to the work area and its workspace. An app opens
//   there next time (size, position and workspace are separate options).
// - Grid: when a move or resize made with the pointer ends, the window's edges go to grid lines
//   (WindowSlots.snapToGrid).
// - Open apps: kept across a restart; logging out (every window closing at once, then the
//   compositor going away) never empties the set.
//
// Stored in its own file (window-memory.json), not a settings group: it changes on every drag,
// and settings saves are broadcast and recorded for undo.
import { GRID_SIZES, relativeRect, snapToGrid, slotOf } from "./WindowSlots.js";

const BEHAVIOR_DEFAULTS = Object.freeze({
  snapToGrid: true, snapGrid: "medium", rememberSize: true, rememberPosition: false, rememberWorkspace: false, reopenAppsOnLogin: false,
});
const MAX_APPS = 200;

/** The desktop-behavior options this uses, with their defaults. */
export function memoryOptions(behavior = {}) {
  const out = { ...BEHAVIOR_DEFAULTS };
  for (const key of Object.keys(BEHAVIOR_DEFAULTS)) if (behavior?.[key] !== undefined && behavior[key] !== null) out[key] = behavior[key];
  if (!GRID_SIZES[out.snapGrid]) out.snapGrid = BEHAVIOR_DEFAULTS.snapGrid;
  return out;
}

/**
 * A view's rectangle on its own workspace. Wayfire reports geometry relative to the output's
 * current workspace, so a window on the workspace to the right has x past the screen width.
 */
export function onItsWorkspace(rect, workspace, current, screen) {
  if (!workspace || !current || !screen?.width) return { ...rect };
  return {
    x: rect.x - (workspace.x - current.x) * screen.width,
    y: rect.y - (workspace.y - current.y) * screen.height,
    width: rect.width,
    height: rect.height,
  };
}

/**
 * The place-next request for an app's next window from its last place and the options, or null.
 * Size and position: the whole rectangle. Size alone: that size, centred. Position alone: the
 * app's own size (from its manifest), at that position.
 */
export function launchRequest(appId, last, options, ownSize = null) {
  const rect = last?.rect;
  if (!rect) return null;
  const { rememberSize, rememberPosition } = options;
  if (rememberSize && rememberPosition) return { appId, relative: true, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  if (rememberSize) return { appId, relative: true, x: Math.max(0, (1 - rect.width) / 2), y: Math.max(0, (1 - rect.height) / 2), width: rect.width, height: rect.height };
  if (rememberPosition && last.workarea && ownSize?.width && ownSize?.height) {
    const wa = last.workarea;
    return { appId, x: Math.round(wa.x + rect.x * wa.width), y: Math.round(wa.y + rect.y * wa.height), width: ownSize.width, height: ownSize.height };
  }
  return null;
}

export default class WindowMemory {
  /**
   * @param {object} deps
   * @param {() => Promise<object>} deps.compositor  call(method, data), setWorkspace(x, y, output)
   * @param {() => object} deps.openSession  a CompositorSession (request, on("event"), on("closed"))
   * @param {(view: object) => Promise<string|null>} deps.appOf  the app id of a view, or null for non-app windows
   * @param {(appId: string) => boolean} deps.skip  apps not to remember or snap (mini, resident)
   * @param {() => Promise<object>} deps.behavior  the desktop-behavior settings
   * @param {{ read(): Promise<object|null>, write(state: object): Promise<void> }} deps.store
   */
  constructor({ compositor, openSession, appOf, skip = () => false, behavior, store, log = null, launch = null, markerOf = async () => null,
    settleMs = 350, saveMs = 1200, closeGraceMs = 5000, reopenDelayMs = 6000, now = () => Date.now(), timers = { setTimeout, clearTimeout } }) {
    Object.assign(this, { compositor, openSession, appOf, skip, behavior, store, log, launch, markerOf, settleMs, saveMs, closeGraceMs, reopenDelayMs, now, timers });
    this.views = new Map(); // view id -> { view, appId }
    this.pressed = false;
    this.dragged = new Map(); // view id -> rect when the press began
    this.settleTimers = new Map();
    this.closing = new Map(); // appId -> timer: removed from the open set unless the compositor goes
    this.pendingWorkspace = new Map(); // appId -> { x, y, switchTo, until }
    this.restoring = new Set(); // apps being reopened after a restart: their whole place, no switch
    this.state = null;
    this.saveTimer = null;
    this.session = null;
    this.stopped = false;
  }

  async _state() {
    if (!this.state) {
      const stored = (await this.store.read().catch(() => null)) || {};
      this.state = { last: { ...(stored.last || {}) }, open: Array.isArray(stored.open) ? [...stored.open] : [], marker: stored.marker || null };
    }
    return this.state;
  }

  _scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = this.timers.setTimeout(() => {
      this.saveTimer = null;
      return this.flush().catch((error) => this.log?.warn?.(`Window memory not saved: ${error.message}`));
    }, this.saveMs);
  }

  async flush() {
    if (!this.state) return;
    const last = Object.entries(this.state.last).sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, MAX_APPS);
    await this.store.write({ version: 1, last: Object.fromEntries(last), open: this.state.open, marker: this.state.marker });
  }

  /** Connects to the compositor's event stream; reconnects when it drops. */
  async start() {
    if (this.stopped || this.session) return;
    const session = this.openSession();
    this.session = session;
    session.on("event", (event) => { this.handle(event).catch((error) => this.log?.warn?.(`Window event failed: ${error.message}`)); });
    session.on("closed", () => {
      if (this.session !== session) return;
      this.session = null;
      this.compositorGone();
      if (!this.stopped) this.timers.setTimeout(() => this.start().catch(() => {}), 2000);
    });
    try {
      await session.request("appmage/subscribe-input", {});
      const listed = await session.request("appmage/list-views").catch(() => null);
      const state = await this._state();
      for (const view of listed?.views || []) {
        const appId = await this._seen(view);
        // Windows opened while this server was not running (a restart of it) are open too.
        if (appId && !this.skip(appId) && !state.open.includes(appId)) { state.open.push(appId); this._scheduleSave(); }
      }
      // After a login the desktop needs a moment before apps can open in it.
      this.timers.setTimeout(() => this.reopenAfterRestart().catch((error) => this.log?.warn?.(`Reopening apps failed: ${error.message}`)), this.reopenDelayMs);
    } catch (error) {
      this.log?.debug?.(`Window memory waiting for the compositor: ${error.message}`);
      if (this.session === session) {
        this.session = null;
        session.close?.();
        if (!this.stopped) this.timers.setTimeout(() => this.start().catch(() => {}), 2000);
      }
    }
  }

  stop() {
    this.stopped = true;
    this.session?.close?.();
    this.session = null;
  }

  /** The compositor went away (logout, shutdown, crash): windows closing now stay in the open set. */
  compositorGone() {
    for (const timer of this.closing.values()) this.timers.clearTimeout(timer);
    this.closing.clear();
    this.pressed = false;
    this.dragged.clear();
  }

  async _seen(view) {
    if (!view?.toplevel || view.id === undefined) return null;
    const known = this.views.get(view.id);
    // A window's title (which names its app) can arrive after it maps: resolve again until known.
    const appId = known?.appId && known.view?.title === view.title ? known.appId : (known?.appId || await this.appOf(view).catch(() => null));
    this.views.set(view.id, { view, appId });
    return appId;
  }

  async handle(event) {
    const name = event?.event;
    if (name === "appmage/button#") {
      if (event.button !== "left") return;
      if (event.state === "pressed") { this.pressed = true; this.dragged.clear(); return; }
      this.pressed = false;
      for (const [id, before] of this.dragged) this._settle(id, before);
      this.dragged.clear();
      return;
    }
    if (name !== "appmage/view#" || !event.view) return;
    const { change, view } = event;
    if (change === "unmapped") return this._closed(view);
    const prior = this.views.get(view.id)?.view;
    const knownBefore = this.views.get(view.id)?.appId;
    const appId = await this._seen(view);
    if (!appId) return;
    // Opened: as it maps, or when its title first names its app.
    if (change === "mapped" || (prior && !knownBefore)) return this._opened(appId, view);
    if (change === "geometry") {
      if (this.pressed && prior && !this.dragged.has(view.id)) this.dragged.set(view.id, rectOf(prior));
      this._dirty(view.id);
    }
  }

  async _opened(appId, view) {
    const state = await this._state();
    const timer = this.closing.get(appId);
    if (timer) { this.timers.clearTimeout(timer); this.closing.delete(appId); }
    if (!state.open.includes(appId) && !this.skip(appId)) { state.open.push(appId); this._scheduleSave(); }
    const pending = this.pendingWorkspace.get(appId);
    if (pending) {
      this.pendingWorkspace.delete(appId);
      if (pending.until >= this.now()) await this._toWorkspace(view, pending).catch((error) => this.log?.warn?.(`${appId} not moved to its workspace: ${error.message}`));
    }
    this._dirty(view.id);
  }

  async _closed(view) {
    const entry = this.views.get(view.id);
    this.views.delete(view.id);
    const appId = entry?.appId;
    if (!appId) return;
    if ([...this.views.values()].some((v) => v.appId === appId)) return; // another window of it is open
    const state = await this._state();
    if (!state.open.includes(appId) || this.closing.has(appId)) return;
    this.closing.set(appId, this.timers.setTimeout(() => {
      this.closing.delete(appId);
      if (!this.session) return; // the compositor went away meanwhile: a logout, not a close
      state.open = state.open.filter((a) => a !== appId);
      this._scheduleSave();
    }, this.closeGraceMs));
  }

  _dirty(viewId) {
    const old = this.settleTimers.get(`r${viewId}`);
    if (old) this.timers.clearTimeout(old);
    this.settleTimers.set(`r${viewId}`, this.timers.setTimeout(() => {
      this.settleTimers.delete(`r${viewId}`);
      return this.record(viewId).catch((error) => this.log?.debug?.(`Window place not recorded: ${error.message}`));
    }, this.settleMs * 2));
  }

  _settle(viewId, before) {
    const old = this.settleTimers.get(`s${viewId}`);
    if (old) this.timers.clearTimeout(old);
    this.settleTimers.set(`s${viewId}`, this.timers.setTimeout(() => {
      this.settleTimers.delete(`s${viewId}`);
      return this.snap(viewId, before).catch((error) => this.log?.debug?.(`Window not snapped: ${error.message}`));
    }, this.settleMs));
  }

  /** The view's geometry, work area and workspace, as the compositor has them now. */
  async _where(viewId) {
    const c = await this.compositor();
    const g = await c.call("appmage/set-view-geometry", { id: Number(viewId), query: true });
    if (!g || g.error || !g.workarea) return null;
    const view = this.views.get(viewId)?.view || {};
    const targets = (await c.call("appmage/get-workspaces").catch(() => null))?.targets || [];
    const current = targets.find((t) => t.current && (!view.output || t.output === view.output)) || targets.find((t) => t.current);
    const screen = current ? { width: current.logicalWidth, height: current.logicalHeight } : null;
    const workspace = view.workspace || (current ? { x: current.workspaceX, y: current.workspaceY } : null);
    const here = current ? { x: current.workspaceX, y: current.workspaceY } : null;
    return {
      raw: { x: g.x, y: g.y, width: g.width, height: g.height },
      rect: onItsWorkspace({ x: g.x, y: g.y, width: g.width, height: g.height }, workspace, here, screen),
      workarea: g.workarea, workspace, grid: current ? { width: current.gridWidth, height: current.gridHeight } : null, output: view.output || null,
    };
  }

  /** Keeps where an app's window is now as its last place. */
  async record(viewId) {
    const entry = this.views.get(viewId);
    if (!entry?.appId || this.skip(entry.appId) || entry.view.minimized) return null;
    const where = await this._where(viewId);
    if (!where) return null;
    const state = await this._state();
    const place = {
      rect: relativeRect(where.workarea, where.rect),
      workarea: where.workarea,
      ...(where.workspace ? { workspace: { x: where.workspace.x, y: where.workspace.y } } : {}),
      ...(where.output ? { output: where.output } : {}),
      at: this.now(),
    };
    const before = state.last[entry.appId];
    if (before && JSON.stringify({ ...before, at: 0 }) === JSON.stringify({ ...place, at: 0 })) return before;
    state.last[entry.appId] = place;
    this._scheduleSave();
    return place;
  }

  /** After a pointer move or resize: the window's edges onto the grid (when the option is on). */
  async snap(viewId, before) {
    const entry = this.views.get(viewId);
    if (!entry?.appId || this.skip(entry.appId) || entry.view.minimized) return null;
    const options = memoryOptions(await this.behavior().catch(() => ({})));
    if (!options.snapToGrid) return null;
    const where = await this._where(viewId);
    if (!where) return null;
    // A window that fills a slot (an edge snap, a tile) or the whole work area is already in place.
    if (slotOf(where.workarea, where.raw, 2)) return null;
    const next = snapToGrid(where.workarea, before, where.raw, GRID_SIZES[options.snapGrid]);
    if (!next) return null;
    const c = await this.compositor();
    const reply = await c.call("appmage/set-view-geometry", { id: Number(viewId), ...next });
    if (reply?.error) throw new Error(String(reply.error));
    return next;
  }

  async _toWorkspace(view, { x, y, switchTo }) {
    if (view.workspace && view.workspace.x === x && view.workspace.y === y) return; // already there
    const c = await this.compositor();
    const reply = await c.call("vswitch/send-view", { x, y, "view-id": Number(view.id) });
    if (reply?.error) throw new Error(String(reply.error));
    if (switchTo) await c.setWorkspace?.(x, y, view.output || null);
  }

  /** An app's last place, as stored. */
  async lastPlace(appId) {
    return (await this._state()).last[appId] || null;
  }

  /**
   * Where an app's next window opens, from its last place and the options (null: the desktop's
   * own choice). The workspace is applied when the window maps.
   */
  async launchPlacement(app) {
    const appId = app?.id || app;
    if (!appId || this.skip(appId)) return null;
    const everything = this.restoring.delete(appId);
    const switchTo = !everything;
    const last = await this.lastPlace(appId);
    if (!last) return null;
    const options = everything ? { ...memoryOptions(), rememberSize: true, rememberPosition: true, rememberWorkspace: true }
      : memoryOptions(await this.behavior().catch(() => ({})));
    if (options.rememberWorkspace && last.workspace) {
      this.pendingWorkspace.set(appId, { x: last.workspace.x, y: last.workspace.y, switchTo, until: this.now() + 15000 });
    }
    const request = launchRequest(appId, last, options, app?.width && app?.height ? { width: app.width, height: app.height } : null);
    // On the monitor it was on; the compositor takes the one in use when that is not connected.
    return request && options.rememberPosition && last.output ? { ...request, output: last.output } : request;
  }

  /**
   * After a restart or re-login (once per compositor start): reopen the apps that were open, in
   * their places and workspaces, without switching workspace.
   */
  async reopenAfterRestart() {
    const state = await this._state();
    const marker = await this.markerOf().catch(() => null);
    if (!marker || state.marker === marker) return { reopened: [] };
    const wanted = [...state.open];
    state.marker = marker;
    this._scheduleSave();
    const options = memoryOptions(await this.behavior().catch(() => ({})));
    if (!options.reopenAppsOnLogin || !this.launch) return { reopened: [] };
    const running = new Set([...this.views.values()].map((v) => v.appId).filter(Boolean));
    const reopened = [];
    for (const appId of wanted) {
      if (running.has(appId) || this.skip(appId)) continue;
      this.restoring.add(appId);
      try {
        await this.launch(appId);
        reopened.push(appId);
      } catch (error) {
        this.restoring.delete(appId);
        this.log?.warn?.(`${appId} not reopened: ${error.message}`);
      }
    }
    if (reopened.length) this.log?.info?.(`Reopened after restart: ${reopened.join(", ")}`);
    return { reopened };
  }

  /** What is remembered, for Settings and the Assistant. */
  async describe() {
    const state = await this._state();
    return {
      apps: Object.entries(state.last).map(([app, p]) => ({ app, rect: p.rect, ...(p.workspace ? { workspace: p.workspace } : {}), at: p.at })),
      open: [...state.open],
    };
  }

  /** Forget an app's last place (or every app's). */
  async forget(appId = null) {
    const state = await this._state();
    if (appId) delete state.last[appId];
    else state.last = {};
    await this.flush();
    return { ok: true, verified: true, forgotten: appId || "all" };
  }
}

function rectOf(view) {
  return { x: Number(view.localX ?? view.x) || 0, y: Number(view.localY ?? view.y) || 0, width: Number(view.width) || 0, height: Number(view.height) || 0 };
}

