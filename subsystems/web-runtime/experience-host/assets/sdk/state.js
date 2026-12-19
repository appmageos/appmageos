// AppMage Experience SDK -- ExperienceState (spec §7's State placeholder)
// Structured, serializable Experience state used for hot module replacement,
// entrypoint transitions, recovery and future persistence hooks. Composes
// with World's existing per-System serializeState()/restoreState() contract
// (spec §9.3) rather than inventing a second state model.
class ExperienceState {
  constructor() {
    this.data = {};
  }

  set(key, value) {
    this.data[key] = value;
  }

  get(key) {
    return this.data[key];
  }

  serialize() {
    return JSON.stringify(this.data);
  }

  static deserialize(json) {
    const state = new ExperienceState();
    try {
      state.data = json ? JSON.parse(json) : {};
    } catch {
      state.data = {};
    }
    return state;
  }

  // Module hot-reload's "capture relevant state" step (spec §9.3/§9).
  static captureFromWorld(world) {
    const state = new ExperienceState();
    for (const [name, system] of world.systems) {
      const captured = typeof system.serializeState === "function" ? system.serializeState() : null;
      if (captured !== null && captured !== undefined) state.set(name, captured);
    }
    return state;
  }

  // The matching "restore compatible state" step.
  restoreToWorld(world) {
    for (const [key, value] of Object.entries(this.data)) {
      const system = world.systems.get(key);
      if (system && typeof system.restoreState === "function") system.restoreState(value);
    }
  }
}

window.AppMageExperienceSDK = window.AppMageExperienceSDK || {};
window.AppMageExperienceSDK.State = ExperienceState;
