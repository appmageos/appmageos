// AppMage Experience SDK -- ExperienceContext
// Composition-first (spec §7): every module receives this shared context
// instead of reaching for globals. Deliberately small -- add fields only
// when a real module needs them, not speculatively.
class ExperienceContext {
  constructor({ engine, scene, scheduler, babylon, moduleRegistry, emitToNative, postNativeOp, isOverlay, settleAfterGeometryChange }) {
    this.engine = engine;
    this.scene = scene;
    this.scheduler = scheduler;
    // Advanced environment code may reach the native Babylon namespace
    // directly when required (spec §3.1) -- exposed, not hidden.
    this.babylon = babylon;
    this.events = new EventTarget();
    this.state = new Map();
    this.world = null; // set once the active EntryPoint's World is created
    // Runtime-host-injected outbound event emitter (wraps notifyNative /
    // runtime.emit -- see experience-runtime.html) -- how anything in the
    // SDK/project pushes a structured event out to native/the OS without
    // each module needing to know about window.webkit.messageHandlers
    // itself. AssetSet.require() uses this for "asset.requested".
    this._emitToNative = emitToNative || (() => {});
    // Raw native-op poster (e.g. "surface.setInputRegions") -- distinct
    // from emitEvent()/_emitToNative above, which ALWAYS wraps as a
    // generic runtime.emit event. A handful of SDK primitives (currently
    // only InteractionRegionManager) need to invoke an actual typed native
    // op directly, not push a project-level event. Currently only
    // ExperienceSurface (ctx.surface, sdk/surface.js) uses this.
    this._postNativeOp = postNativeOp || (() => {});
    // Runtime-host-injected settle-window trigger (see experience-runtime.
    // html's settleAfterGeometryChange) -- ExperienceSurface.setMode() calls
    // this after a real native geometry change (e.g. fullscreen<->bounded)
    // so the next real frame isn't lost to the same commit race boot/resize
    // already guard against.
    this._settleAfterGeometryChange = settleAfterGeometryChange || (() => {});
    // Whether this session is an "overlay" surface at boot -- ExperienceSurface
    // uses this only to pick its own initial input-mode default; the
    // authoritative mode/input-mode state lives on ctx.surface itself.
    this.isOverlay = Boolean(isOverlay);
    this.surface = null; // set by the runtime host once `this` exists (same pattern as ctx.assets)
    // AssetSet is created by the runtime host (needs `this` to exist
    // first) -- see experience-runtime.html. Left null until then so
    // `ctx.assets` reads cleanly as "not ready yet" rather than throwing.
    this.assets = null;
    // Hot module reload foundation (ModuleRegistry, see sdk/module-loader.js).
    // Entrypoints load reloadable Systems/Controllers through
    // `ctx.loadModule(id)` instead of declaring them inline, so
    // runtime.reloadModule has something stable to target later.
    this.moduleRegistry = moduleRegistry || null;
    // moduleId -> the World.systems key that module's class registers
    // under (System.name). Declared explicitly by the entrypoint via
    // `ctx.registerReloadableSystem(moduleId, SystemClass)` -- runtime.
    // reloadModule and runtime.getReloadableModules both read this, rather
    // than guessing a naming convention.
    this._reloadableSystems = new Map();
    // Generic invocation surface (Runtime Bridge spec §8): project-specific
    // functions like "focusOn"/"setSimSpeed"/"addMoon" register themselves
    // here rather than becoming bespoke Runtime Bridge operations. The
    // Runtime Bridge's `runtime.invoke` operation is the ONLY thing that
    // ever calls into this map -- it never gets new cases added per project.
    this._capabilities = new Map();
    // Canonical aggregate error surface (2026-09-16, "agent flying blind"
    // pass): EVERY structured failure anywhere in this session -- asset
    // resolve/download/model-load failures, a rejected capability
    // invocation, a reload failure -- gets recorded here, so an agent with
    // only RPC access (no logs, no console, no source) can always ask
    // "what has gone wrong in this session" via runtime.getErrors()
    // (experience-runtime.html's dispatcher) instead of failures being
    // visible only in a place nothing queries (a console.log, a 3D label's
    // fixed-width texture, a Promise nobody awaited). Bounded so a
    // long-running session with many transient failures can't leak memory.
    this._errors = [];
  }

  /**
   * Records one structured failure into the session's aggregate error log.
   * `entry` should carry at least `{code, message}`; `stage`/`operation`/
   * `recoverable`/`retryable`/`assetId`/`entityId`/`details` are added
   * where the caller has them. Never throws itself -- recording a failure
   * must never become a second failure.
   */
  recordError(entry) {
    const record = { at: Date.now(), ...entry };
    this._errors.push(record);
    if (this._errors.length > 200) this._errors.shift();
    return record;
  }

  /** The full recorded-failure log (newest last) -- the ONE place `runtime.getErrors()` reads from; see recordError()'s header for why every structured failure funnels here instead of a domain-specific error store. */
  getErrors() {
    return this._errors;
  }

  /** Pushes a structured event out to native/the OS (see the AssetSet/module-reload headers for why this indirection exists instead of each module touching window.webkit directly). */
  emitEvent(event, payload) {
    this._emitToNative(event, payload);
  }

  registerCapability(name, fn) {
    this._capabilities.set(name, fn);
  }

  hasCapability(name) {
    return this._capabilities.has(name);
  }

  invokeCapability(name, args = []) {
    const fn = this._capabilities.get(name);
    if (!fn) {
      const err = new Error(`Unknown capability: ${name}. This experience has: ${this.listCapabilities().join(", ") || "none"}`);
      err.code = "CAPABILITY_NOT_FOUND";
      err.available = this.listCapabilities();
      throw err;
    }
    return fn(...args);
  }

  listCapabilities() {
    return [...this._capabilities.keys()];
  }

  /** Loads (or reloads) a project module by its stable, project-relative id. */
  async loadModule(moduleId) {
    if (!this.moduleRegistry) throw new Error("No ModuleRegistry configured on this context");
    return this.moduleRegistry.load(moduleId);
  }

  /** Declares that `moduleId` backs the System installed in the World under `systemName` -- makes it a runtime.reloadModule target. */
  registerReloadableSystem(moduleId, systemName) {
    this._reloadableSystems.set(moduleId, systemName);
  }

  listReloadableModules() {
    const systems = [...this._reloadableSystems.entries()].map(([moduleId, systemName]) => ({
      moduleId,
      kind: "system",
      systemName,
      generation: this.moduleRegistry?.get(moduleId)?.generation ?? null,
    }));
    // Everything in a project is hot-reloadable: the running entrypoint itself (re-mounted in place, state carried
    // via serializeState/restoreState) and any helper module it loaded (reloaded, then the entrypoint re-mounts so
    // the new code takes effect). There is no "needs a restart" category.
    const loadedHelpers = [...(this.moduleRegistry?.modules?.keys() || [])]
      .filter((id) => !this._reloadableSystems.has(id))
      .map((moduleId) => ({ moduleId, kind: "helper", cascades: "entrypoint", generation: this.moduleRegistry.get(moduleId).generation }));
    const entry = this._entrypointInfo?.() ? [this._entrypointInfo()] : [];
    return [...entry, ...systems, ...loadedHelpers];
  }
}

window.AppMageExperienceSDK = window.AppMageExperienceSDK || {};
window.AppMageExperienceSDK.ExperienceContext = ExperienceContext;
