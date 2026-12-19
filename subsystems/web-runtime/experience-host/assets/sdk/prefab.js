// AppMage Experience SDK -- Prefab (spec §7.9)
// A reusable parameterized composition: given a context and params, produces
// an Entity (usually with Components already attached). Deliberately just a
// thin factory wrapper, not a new object model -- Prefabs exist so agents
// instantiate/parameterize common objects instead of reconstructing them.
class Prefab {
  constructor(factory) {
    if (typeof factory !== "function") {
      throw new TypeError("Prefab requires a factory(ctx, params) function");
    }
    this.factory = factory;
  }

  instantiate(ctx, params = {}) {
    return this.factory(ctx, params);
  }
}

window.AppMageExperienceSDK = window.AppMageExperienceSDK || {};
window.AppMageExperienceSDK.Prefab = Prefab;
