// shell/avatar/renderer/VrmModelLoader.js
//
// Owns all Three.js/three-vrm loading APIs (spec §22, §166 anti-pattern
// "put VRM code into the main overlay/menu class" / "use raw Three.js from
// Settings" — nothing outside this class and VrmAvatarRenderer touches
// GLTFLoader/VRMLoaderPlugin/THREE directly).
//
// Lazy-loaded on purpose (spec §123): the "three" / "@pixiv/three-vrm" /
// "@pixiv/three-vrm-animation" bundles are only imported the first time a
// model actually needs to load, which only happens once the avatar feature
// is enabled. Disabled avatar => these imports never execute => zero bundle
// cost for menus/popovers that share the same overlay document.
//
// Resolution note: unlike tiptap/codemirror/xterm (which are pre-bundled
// IIFE globals under src/client/vendor/*.js), "three" / "@pixiv/three-vrm" /
// "@pixiv/three-vrm-animation" ship real single-file ES modules in
// node_modules already, so they're wired the same way zod/mustache and the
// xterm terminal assets are: served directly from node_modules (the gateway
// already serves /node_modules/* generically) and resolved via the
// `<script type="importmap">` entries in src/client/index.html. No custom
// bundle step is needed or wanted here.

export class VrmModelLoaderError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "VrmModelLoaderError";
    this.code = code || "load_failed";
  }
}

export class VrmModelLoader {
  constructor({ log } = {}) {
    this.log = log || null;
    this._threeModulePromise = null;
  }

  async _loadModules() {
    if (!this._threeModulePromise) {
      this._threeModulePromise = Promise.all([
        import("three"),
        import("three/examples/jsm/loaders/GLTFLoader.js"),
        import("@pixiv/three-vrm"),
      ]);
    }
    return this._threeModulePromise;
  }

  /**
   * Load a VRM model resource by URL. Returns the loaded VRM instance plus
   * the raw glTF result. Never throws for "expected" bad input — always
   * rejects with a VrmModelLoaderError so callers can fall back gracefully
   * (spec §119 model-load-failure policy) instead of crashing the shell.
   *
   * @param {string} url
   * @returns {Promise<{ vrm: object, gltf: object }>}
   */
  async load(url) {
    if (!url || typeof url !== "string") {
      throw new VrmModelLoaderError("No model resource URL provided", "no_resource");
    }
    let THREE, GLTFLoaderModule, ThreeVrm;
    try {
      [THREE, GLTFLoaderModule, ThreeVrm] = await this._loadModules();
    } catch (err) {
      this.log?.error?.("Failed to lazy-load avatar renderer bundle", { errorCode: "bundle_load_failed" });
      throw new VrmModelLoaderError("Avatar renderer bundle failed to load", "bundle_load_failed");
    }

    const { GLTFLoader } = GLTFLoaderModule;
    const { VRMLoaderPlugin } = ThreeVrm;

    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));

    try {
      const gltf = await new Promise((resolve, reject) => {
        loader.load(url, resolve, undefined, reject);
      });
      const vrm = gltf.userData?.vrm;
      if (!vrm) {
        throw new VrmModelLoaderError("glTF resource has no VRM extension data", "not_vrm");
      }
      // No arbitrary external asset fetching from imported models (§20, §596,
      // §128): three-vrm resolves relative to the loader's own resourcePath,
      // never following the model's own metadata into fresh network fetches.
      // VRM 0.x imported models face -Z; three-vrm's rotateVRM0 flips them 180° so they face +Z.
      // AppMage models (Spark V2) are already authored with their front facing +Z towards the camera.
      const isAppMageModel = vrm.meta?.title?.toLowerCase().includes("appmage") || vrm.meta?.name?.toLowerCase().includes("appmage");
      if (vrm.meta?.metaVersion === "0" && !isAppMageModel) {
        ThreeVrm.VRMUtils?.rotateVRM0?.(vrm);
      }

      // Ensure chassis, arms, trims, and visor are fully opaque front-facing geometry
      vrm.scene?.traverse?.((obj) => {
        if (obj.isMesh && obj.material) {
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          mats.forEach((mat) => {
            const name = mat.name || "";
            if (name.includes("Chassis") || name.includes("Body") || name.includes("Trim") || name.includes("Visor_BG") || name.includes("Hands") || name.includes("Arms") || name.includes("Thruster")) {
              mat.transparent = false;
              mat.opacity = 1.0;
              mat.depthWrite = true;
              mat.side = THREE.FrontSide;
            }
          });
        }
      });
      return { vrm, gltf };
    } catch (err) {
      if (err instanceof VrmModelLoaderError) throw err;
      this.log?.error?.("VRM load failed", { operation: "load", errorCode: "parse_or_fetch_failed", resource: url });
      throw new VrmModelLoaderError(`Failed to load VRM resource: ${url}`, "parse_or_fetch_failed");
    }
  }

  /** Release GPU/CPU resources held by a previously loaded VRM (spec §24). */
  dispose(vrm) {
    if (!vrm) return;
    try {
      vrm.scene?.traverse?.((obj) => {
        obj.geometry?.dispose?.();
        const materials = Array.isArray(obj.material) ? obj.material : [obj.material].filter(Boolean);
        for (const material of materials) {
          for (const key of Object.keys(material)) {
            const value = material[key];
            if (value && typeof value === "object" && typeof value.dispose === "function" && key.toLowerCase().includes("map")) {
              value.dispose();
            }
          }
          material.dispose?.();
        }
      });
      vrm.springBoneManager?.reset?.();
    } catch (err) {
      this.log?.warn?.("Error disposing VRM resources (continuing)", { operation: "dispose" });
    }
  }
}
