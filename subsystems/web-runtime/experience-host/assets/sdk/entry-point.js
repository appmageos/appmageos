// AppMage Experience SDK -- EntryPoint / ExperienceApplication (spec §7.1/§7.3)
// An EntryPoint assembles existing modules into one runnable experience and
// should be small -- it imports/composes, it doesn't implement mechanics
// itself. ExperienceApplication owns lifecycle only, no game-specific logic.

class EntryPoint {
  // Subclasses implement mount(ctx) -> World (or void if they build their
  // own World internally and attach it via ctx).
  async mount(_ctx) {
    throw new Error("EntryPoint subclasses must implement mount(ctx)");
  }
  async unmount(_ctx) {}
  // Optional state hooks for in-place entrypoint hot reload (runtime.reloadModule {moduleId:"entrypoints/<id>"}):
  // return plain JSON-safe data from serializeState(ctx) and the replacement receives it in restoreState(ctx, state)
  // right after its mount(). Entrypoints that keep no state of their own can ignore both.
  serializeState(_ctx) { return null; }
  restoreState(_ctx, _state) {}
}

class ExperienceApplication {
  constructor(ctx) {
    this.ctx = ctx;
    this.currentEntryPoint = null;
    this.currentEntryPointId = null;
    this.world = null;
    this._running = false;
  }

  async loadEntryPoint(id, EntryPointClass) {
    if (this.currentEntryPoint) await this.unloadCurrentEntryPoint();
    const entryPoint = new EntryPointClass();
    this.currentEntryPoint = entryPoint;
    this.currentEntryPointClass = EntryPointClass;
    this.currentEntryPointId = id;
    const world = await entryPoint.mount(this.ctx);
    this.world = world || this.world;
    this.ctx.world = this.world; // framework's job, not each EntryPoint's
    this._running = true;
    this.ctx.events.dispatchEvent(new CustomEvent("entrypointLoaded", { detail: { id } }));
    return this.world;
  }

  async switchEntryPoint(id, EntryPointClass) {
    const result = await this.loadEntryPoint(id, EntryPointClass);
    this.ctx.events.dispatchEvent(new CustomEvent("entrypointChanged", { detail: { id } }));
    return result;
  }

  async unloadCurrentEntryPoint() {
    if (!this.currentEntryPoint) return;
    if (this.world) {
      this.world.dispose();
      this.world = null;
    }
    await this.currentEntryPoint.unmount(this.ctx);
    this.currentEntryPoint = null;
    this.currentEntryPointId = null;
  }

  update(dtSeconds) {
    if (this._running && this.world) this.world.update(dtSeconds);
  }

  async suspend() {
    this._running = false;
  }

  async resume() {
    this._running = true;
  }

  async dispose() {
    await this.unloadCurrentEntryPoint();
  }

  // Runtime Bridge support -- runtime.getStatus/getEntryPoint.
  describe() {
    return {
      running: this._running,
      entryPointId: this.currentEntryPointId,
      world: this.world ? this.world.describe() : null,
    };
  }
}

window.AppMageExperienceSDK = window.AppMageExperienceSDK || {};
window.AppMageExperienceSDK.EntryPoint = EntryPoint;
window.AppMageExperienceSDK.ExperienceApplication = ExperienceApplication;
