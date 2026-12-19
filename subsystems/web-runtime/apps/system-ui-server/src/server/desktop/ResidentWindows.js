// ResidentWindows -- apps kept warm and hidden instead of closed (design:
// mini-mode-and-one-assistant-surface.md §1b, app spec "Window modes and resident windows").
//
// Any app whose manifest says `launch.window.resident: true` can be prewarmed at login (its
// window is created hidden), and its close button hides it. Showing it again is only a map:
// the page applies the requested mode's size and layout while hidden, then maps itself. This
// class is the server's record of which warm windows exist and whether they are hidden, the
// budget (how many apps may stay warm), and which hidden ones to let go first.
//
// Nothing here knows about a particular app.

export const DEFAULT_RESIDENT_BUDGET = Object.freeze({ maxApps: 3, maxMemoryMb: 600 });
const SHOW_ACK_MS = 600;

export class ResidentWindows {
  /** @param {{ now?: () => number, log?: object }} options */
  constructor({ now = () => Date.now(), log = null } = {}) {
    this.now = now;
    this.log = log;
    this.windows = new Map(); // appId -> { appId, windowInstanceId, hidden, since, lastShown, memoryMb }
    this._waiters = new Map(); // appId -> Set<resolve>
  }

  /** An app whose manifest declares it resident. */
  static isResident(app) { return Boolean(app?.window?.resident); }

  /** The declared modes ({ normal, mini, ... }), with the older `launch.mini` as a mini mode. */
  static modesOf(app) {
    const modes = { ...(app?.window?.modes || {}) };
    if (!modes.normal && app?.width && app?.height) modes.normal = { width: app.width, height: app.height };
    if (!modes.mini && app?.mini?.width && app?.mini?.height) modes.mini = { width: app.mini.width, height: app.mini.height };
    return modes;
  }

  /** The page reports its own state: created warm (hidden), shown, hidden again, or gone. */
  report({ appId, windowInstanceId, hidden = false, gone = false, memoryMb = null }) {
    if (!appId || !windowInstanceId) throw Object.assign(new Error("appId and windowInstanceId are required."), { code: "INVALID_INPUT" });
    if (gone) { this.windows.delete(appId); return null; }
    const prior = this.windows.get(appId);
    const entry = { appId, windowInstanceId, hidden: Boolean(hidden), since: prior?.since ?? this.now(),
      lastShown: hidden ? (prior?.lastShown ?? 0) : this.now(), memoryMb: Number.isFinite(memoryMb) ? memoryMb : (prior?.memoryMb ?? null) };
    this.windows.set(appId, entry);
    if (!hidden) for (const resolve of this._waiters.get(appId) || []) resolve(true);
    if (!hidden) this._waiters.delete(appId);
    return entry;
  }

  get(appId) { return this.windows.get(appId) || null; }

  /** A warm hidden window that can be shown instead of starting the app. */
  hiddenWindow(appId, windowInstanceId = null) {
    const w = this.windows.get(appId);
    return w && w.hidden && (!windowInstanceId || w.windowInstanceId === windowInstanceId) ? w : null;
  }

  /** Resolves true once the page says it is shown, false after `ms` (its page is gone: crashed,
   * evicted or never loaded), so the launch can fall back to opening the app normally. */
  waitShown(appId, ms = SHOW_ACK_MS) {
    return new Promise((resolve) => {
      const set = this._waiters.get(appId) || new Set();
      const done = (value) => { clearTimeout(timer); set.delete(done); resolve(value); };
      const timer = setTimeout(() => { set.delete(done); this.windows.delete(appId); resolve(false); }, ms);
      set.add(done);
      this._waiters.set(appId, set);
    });
  }

  /**
   * Which apps to prewarm now: resident apps the person has not turned off, newest-used first,
   * within the budget, minus those already warm.
   */
  toPrewarm(apps, { budget = DEFAULT_RESIDENT_BUDGET, disabled = [] } = {}) {
    const off = new Set(disabled);
    const wanted = (apps || []).filter((a) => ResidentWindows.isResident(a) && !off.has(a.id));
    const room = Math.max(0, budget.maxApps - this.windows.size);
    return wanted.filter((a) => !this.windows.has(a.id)).slice(0, room);
  }

  /**
   * Hidden windows to let go: over the app count, over the memory budget, or all of them under
   * memory pressure. The least recently shown goes first; a shown window is never evicted.
   */
  toEvict({ budget = DEFAULT_RESIDENT_BUDGET, pressure = false, disabled = [] } = {}) {
    const off = new Set(disabled);
    const hidden = [...this.windows.values()].filter((w) => w.hidden).sort((a, b) => a.lastShown - b.lastShown);
    const out = hidden.filter((w) => off.has(w.appId));
    if (pressure) return hidden;
    let count = this.windows.size - out.length;
    let memory = [...this.windows.values()].filter((w) => !out.includes(w)).reduce((sum, w) => sum + (w.memoryMb || 0), 0);
    for (const w of hidden) {
      if (out.includes(w)) continue;
      if (count <= budget.maxApps && memory <= budget.maxMemoryMb) break;
      out.push(w);
      count -= 1;
      memory -= w.memoryMb || 0;
    }
    return out;
  }

  list() { return [...this.windows.values()].map((w) => ({ ...w })); }
}
