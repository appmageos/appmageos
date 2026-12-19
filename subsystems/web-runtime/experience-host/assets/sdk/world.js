// AppMage Experience SDK -- World / System (spec §7.4/§7.8)
// A World is reusable world-level composition + shared state, holding
// Entities and coordinating Systems. Systems process entities/world state;
// each exposes a predictable but partial lifecycle (not every System needs
// every method).

class System {
  constructor() {
    this.world = null; // set by World.useSystem
  }
  initialize() {}
  start() {}
  update(_dtSeconds) {}
  handleEvent(_event) {}
  serializeState() { return null; }
  restoreState(_state) {}
  dispose() {}
}

class World {
  constructor(ctx) {
    this.ctx = ctx;
    this.entities = new Map();
    this.systems = new Map();
  }

  addEntity(entity) {
    entity.world = this;
    this.entities.set(entity.id, entity);
    this._fidelityChanged();
    return entity;
  }

  /** Per-class entity counts plus the notes of illustrative entities (completion bar U2). */
  fidelityReport() {
    const counts = { "real-data": 0, "real-asset": 0, illustrative: 0, unclassified: 0 };
    const notes = new Set();
    for (const e of this.entities.values()) {
      const f = e.fidelity || { class: "unclassified" };
      counts[f.class] = (counts[f.class] || 0) + 1;
      if (f.class === "illustrative" && f.note) notes.add(f.note);
    }
    return { counts, illustrativeNotes: [...notes] };
  }

  _fidelityChanged() {
    const { counts, illustrativeNotes } = this.fidelityReport();
    let el = document.getElementById("appmage-fidelity");
    if (!counts.illustrative) { el?.remove(); return; }
    if (!el) {
      el = document.createElement("div");
      el.id = "appmage-fidelity";
      el.style.cssText = "position:fixed;right:8px;bottom:6px;max-width:40vw;text-align:right;font:11px/1.35 system-ui,sans-serif;color:#ffd27a;text-shadow:0 0 3px #000,0 0 3px #000;pointer-events:none;user-select:none;z-index:2147483000;";
      document.body.appendChild(el);
    }
    el.textContent = `Illustrative${illustrativeNotes.length ? ": " + illustrativeNotes.join("; ") : ""}`;
  }

  getEntity(id) {
    return this.entities.get(id) || null;
  }

  removeEntity(id) {
    const entity = this.entities.get(id);
    if (entity) {
      entity.dispose();
      this.entities.delete(id);
    }
  }

  listEntities() {
    return [...this.entities.keys()];
  }

  useSystem(SystemClass) {
    const name = SystemClass.name;
    if (this.systems.has(name)) return this.systems.get(name);
    const system = new SystemClass();
    system.world = this;
    this.systems.set(name, system);
    system.initialize();
    system.start();
    return system;
  }

  /**
   * Installs an already-constructed System instance under an explicit name
   * (the reloadable-module ABI's `create(ctx)` returns an instance, not a
   * class, so there's no `SystemClass.name` to key off of the way
   * useSystem() does). Does NOT call initialize()/start() -- callers
   * (normal mount, or runtime.reloadModule) are responsible for that, since
   * a reload's replacement instance needs restoreState() to run between
   * initialize() and start() in some cases.
   */
  installSystem(name, system) {
    system.world = this;
    this.systems.set(name, system);
    return system;
  }

  getSystem(name) {
    return this.systems.get(name) || null;
  }

  update(dtSeconds) {
    for (const entity of this.entities.values()) entity.update(dtSeconds);
    for (const system of this.systems.values()) system.update(dtSeconds);
  }

  dispose() {
    // Systems come from project/library modules and controllers; not all define dispose(), and one failing must not stop the rest.
    for (const system of this.systems.values()) { try { system.dispose?.(); } catch (err) { this.ctx?.recordError?.({ code: "SYSTEM_DISPOSE_FAILED", message: String(err && err.message || err), stage: "dispose", recoverable: true }); } }
    this.systems.clear();
    for (const entity of this.entities.values()) entity.dispose();
    this.entities.clear();
  }

  // Runtime Bridge support -- runtime.getWorldState/listEntities.
  describe() {
    return {
      entityCount: this.entities.size,
      fidelity: this.fidelityReport(),
      entities: [...this.entities.values()].map(e => e.describe()),
      systems: [...this.systems.keys()],
    };
  }
}

window.AppMageExperienceSDK = window.AppMageExperienceSDK || {};
window.AppMageExperienceSDK.World = World;
window.AppMageExperienceSDK.System = System;
