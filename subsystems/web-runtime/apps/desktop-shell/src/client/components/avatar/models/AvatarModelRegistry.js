// shell/avatar/models/AvatarModelRegistry.js
//
// Owns the catalogue of avatar VRM models (built-in + imported). Phase 1/2
// scope: a plain in-memory registry that AvatarLifecycleController/
// VrmModelLoader consult to resolve a modelId into a loadable resource URL.
//
// Spec: agent-avatar-shell-overlay-architecture.md §15-21.
//
// Bundled models are package-owned; user imports remain separate runtime data.

export class AvatarModelRegistry {
  constructor() {
    /** @type {Map<string, object>} */
    this._models = new Map();
    this._imported = new Map();

    // Register official AppMageOS 3D Mascot model (V2 Enhanced & Articulated) - Primary Default
    this.register({
      id: "appmage-spark-v2",
      displayName: "AppMage Spark V2 (Enhanced & Articulated)",
      resource: new URL("../../../../../assets/avatar/models/AppMage_Spark_v2.vrm", import.meta.url).href,
      vrmVersion: "0.0",
      gender: "neutral",
      recommendedScale: 1.0,
      builtIn: true,
      license: {
        creator: "AppMageOS Team",
        commercialUsage: "Allow",
        permission: "Everyone",
      },
    });

    // Register official AppMageOS Glowing Halo model (Energy Ring & Satellites)
    this.register({
      id: "appmage-halo",
      displayName: "AppMage Halo (Glowing Energy Ring)",
      resource: new URL("../../../../../assets/avatar/models/AppMage_Halo.vrm", import.meta.url).href,
      vrmVersion: "0.0",
      gender: "neutral",
      recommendedScale: 1.0,
      builtIn: true,
      license: {
        creator: "AppMageOS Team",
        commercialUsage: "Allow",
        permission: "Everyone",
      },
    });
  }

  /**
   * Register a built-in or imported model descriptor.
   * @param {{id:string, displayName:string, resource:string, vrmVersion?:string,
   *          recommendedScale?:number, builtIn?:boolean, license?:object}} descriptor
   */
  register(descriptor) {
    if (!descriptor || typeof descriptor.id !== "string" || !descriptor.id) return;
    const target = descriptor.builtIn ? this._models : this._imported;
    target.set(descriptor.id, { builtIn: false, ...descriptor });
  }

  get(id) {
    if (id === "spark-cyber-bot" || id === "appmage-spark") {
      return this._models.get("appmage-spark-v2") || this._models.get(id);
    }
    return this._models.get(id) || this._imported.get(id) || null;
  }

  list() {
    return [...this._models.values(), ...this._imported.values()];
  }

  listBuiltIn() {
    return [...this._models.values()];
  }

  hasAny() {
    return this._models.size > 0 || this._imported.size > 0;
  }

  /** First built-in model, used as the default/fallback avatar. */
  getDefault() {
    return this._models.values().next().value || null;
  }
}
