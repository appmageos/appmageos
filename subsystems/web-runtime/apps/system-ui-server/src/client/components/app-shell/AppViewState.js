// Every app keeps its own settings and view state between openings, with no
// persistence code of its own. An app's root component declares the properties that are its state:
//
//   static rememberedState = ["isScientific", "isHistoryOpen", "history"];
//
// OsAppShellBase restores them just before the app's initialize() (through the component's own
// setters, so the app builds its view from them as from any initial value) and saves them when
// they change:
// checked after pointer and key interaction, when the window is hidden or closed, and every few
// seconds while it is visible (changes made by the Assistant's commands). Stored per app per user
// by AppStateRpc. Design: project/docs/architecture/design/ui/window-memory-snapping-and-app-state.md

/** The declared keys of a component (its class's static rememberedState), deduplicated. */
export function rememberedKeys(component) {
  const keys = component?.constructor?.rememberedState;
  return Array.isArray(keys) ? [...new Set(keys.filter((k) => typeof k === "string" && k && !k.startsWith("__")))] : [];
}

/** The declared values as plain JSON (functions, DOM nodes and undefined are left out). */
export function snapshotState(component, keys) {
  const out = {};
  for (const key of keys) {
    let value;
    try { value = component[key]; } catch { continue; }
    if (value === undefined || typeof value === "function") continue;
    try {
      const json = JSON.stringify(value);
      if (json !== undefined) out[key] = JSON.parse(json);
    } catch { /* not JSON: not state */ }
  }
  return out;
}

/** Put stored values back through the component's setters; only declared keys. Returns those applied. */
export function applyState(component, keys, stored) {
  const applied = {};
  if (!stored || typeof stored !== "object") return applied;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(stored, key)) continue;
    try {
      component[key] = stored[key];
      applied[key] = stored[key];
    } catch { /* a read-only property: skipped */ }
  }
  return applied;
}

export class AppViewState {
  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }

  /**
   * @param {object} component  the app's root component (has config.appId and rpc())
   * @param {{ rpc?: Function, target?: EventTarget, doc?: Document, intervalMs?: number, debounceMs?: number }} options
   */
  constructor(component, { rpc = null, target = null, doc = null, intervalMs = 4000, debounceMs = 600 } = {}) {
    this.component = component;
    this.appId = component?.config?.appId || null;
    this.keys = rememberedKeys(component);
    this.rpc = rpc || ((method, params) => component.rpc(method, params));
    this.target = target || (typeof window !== "undefined" ? window : null);
    this.doc = doc || (typeof document !== "undefined" ? document : null);
    this.intervalMs = intervalMs;
    this.debounceMs = debounceMs;
    this.enabled = false;
    this.saved = null;
    this.applied = {};
    this.timer = null;
    this.interval = null;
    this.listeners = [];
  }

  get active() { return Boolean(this.appId && this.keys.length); }

  /**
   * Read the stored state and apply it, before the app builds its view (so the app renders from
   * it as from any initial value). Call start() once the app is ready to watch for changes.
   */
  async restore() {
    if (!this.active) return {};
    let reply = null;
    try {
      reply = await this.rpc("AppStateRpc.getAppState", { appId: this.appId });
    } catch (error) {
      this.log.warn(`App state not read for ${this.appId}: ${error?.message || error}`);
    }
    this.enabled = reply?.enabled !== false;
    this.applied = this.enabled && reply?.state ? applyState(this.component, this.keys, reply.state) : {};
    return this.applied;
  }

  /** After the app's initialize(): its hook for restored values, then watch for changes. */
  async start() {
    if (!this.active) return;
    if (Object.keys(this.applied || {}).length && typeof this.component.onStateRestored === "function") {
      try { await this.component.onStateRestored(this.applied); } catch (error) { this.log.warn(`onStateRestored failed: ${error?.message || error}`); }
    }
    this.saved = JSON.stringify(snapshotState(this.component, this.keys));
    if (this.enabled) this.watch();
  }

  watch() {
    const on = (target, type, fn, opts) => {
      if (!target?.addEventListener) return;
      target.addEventListener(type, fn, opts);
      this.listeners.push(() => target.removeEventListener(type, fn, opts));
    };
    const soon = () => this.schedule();
    for (const type of ["pointerup", "keyup", "change"]) on(this.target, type, soon, { capture: true, passive: true });
    on(this.doc, "visibilitychange", () => { if (this.doc.visibilityState === "hidden") this.save(); });
    on(this.target, "pagehide", () => this.save());
    if (this.intervalMs > 0) {
      this.interval = setInterval(() => { if (!this.doc || this.doc.visibilityState !== "hidden") this.save(); }, this.intervalMs);
    }
  }

  schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.save(), this.debounceMs);
  }

  /** Save when the declared values differ from the last saved ones. */
  async save() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.active || !this.enabled) return false;
    const state = snapshotState(this.component, this.keys);
    const json = JSON.stringify(state);
    if (json === this.saved) return false;
    this.saved = json;
    try {
      const reply = await this.rpc("AppStateRpc.setAppState", { appId: this.appId, state });
      if (reply?.skipped) this.enabled = false;
      return true;
    } catch (error) {
      this.saved = null; // try again next time
      this.log.warn(`App state not saved for ${this.appId}: ${error?.message || error}`);
      return false;
    }
  }

  async destroy() {
    await this.save().catch(() => {});
    clearInterval(this.interval);
    clearTimeout(this.timer);
    for (const off of this.listeners.splice(0)) off();
  }
}

/**
 * Wrap a component's initialize() so its declared state is restored just before it (called by
 * OsAppShellBase's constructor; a no-op for a component that declares nothing).
 */
export function bindAppViewState(component, options = {}) {
  if (!rememberedKeys(component).length || typeof component.initialize !== "function") return null;
  const viewState = new AppViewState(component, options);
  const own = component.initialize;
  component.initialize = async function initializeWithState(...args) {
    await viewState.restore();
    const result = await own.apply(this, args);
    await viewState.start();
    return result;
  };
  return viewState;
}
