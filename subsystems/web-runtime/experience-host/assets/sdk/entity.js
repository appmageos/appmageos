// AppMage Experience SDK -- Entity / Component (spec §7.6/§7.7)
// Entities gain functionality through Components, not subclassing. An
// Entity is a thin id+transform+component-bag; a Component is
// focused behavior/data attached to one Entity.

class Component {
  constructor() {
    this.entity = null; // set by Entity.addComponent
  }
  // Lifecycle -- not every component needs every method (spec §7.8's rule
  // for Systems applies equally here: implement only what you use).
  initialize() {}
  update(_dtSeconds) {}
  dispose() {}
}

class Entity {
  constructor(id, { mesh = null } = {}) {
    this.id = id;
    this.mesh = mesh; // the underlying Babylon TransformNode/Mesh, if any
    this.components = new Map();
    this.destroyed = false;
    // Provenance class (completion bar U2): "real-data" | "real-asset" |
    // "illustrative" | "unclassified" (nothing declared yet). attachModel()
    // sets "real-asset" itself; a project marks stand-ins with setFidelity().
    this.fidelity = { class: "unclassified", note: null };
  }

  setFidelity(cls, note = null) {
    if (!["real-data", "real-asset", "illustrative"].includes(cls)) throw new Error(`Unknown fidelity class "${cls}"`);
    this.fidelity = { class: cls, note };
    this.mesh?.metadata && (this.mesh.metadata.fidelity = this.fidelity);
    this.world?._fidelityChanged?.();
    return this;
  }

  addComponent(name, component) {
    component.entity = this;
    this.components.set(name, component);
    component.initialize();
    return component;
  }

  getComponent(name) {
    return this.components.get(name) || null;
  }

  removeComponent(name) {
    const component = this.components.get(name);
    if (component) {
      component.dispose();
      this.components.delete(name);
    }
  }

  update(dtSeconds) {
    for (const component of this.components.values()) component.update(dtSeconds);
  }

  /**
   * Replaces this entity's current mesh (typically a primitive placeholder)
   * with a real loaded model's content (2026-09-16 "make Experience
   * practical" pass, item 1 -- generic model attachment, no format/domain
   * knowledge here). `container` is a Babylon AssetContainer (the normal
   * asset-container path, e.g. from `ctx.assets.loadModel()`).
   *
   * - Hierarchy-preserving: every root-level node/mesh in the container is
   *   reparented under ONE new wrapper TransformNode -- multi-mesh models
   *   stay a single coherent object as far as Entity/World are concerned
   *   (one id, one transform), while their own internal hierarchy is left
   *   completely untouched.
   * - Pivot/root handling: the wrapper is created at the OLD mesh's
   *   position/rotation/scaling (when `preserveTransform` -- the default),
   *   so a model swap never visibly "jumps" -- the same contract
   *   library/prefabs#Vehicle's existing hand-rolled swap already
   *   established, generalized here instead of re-implemented per prefab.
   * - Automatic scale normalization: optional `targetSize` uniformly
   *   scales the wrapper so the model's own longest bounding-box dimension
   *   becomes exactly `targetSize` world units -- real downloaded models
   *   arrive at wildly different native scales (millimeters vs meters vs
   *   arbitrary units) and a caller asking for "about this big" shouldn't
   *   need to know a specific model's native units.
   * - Materials/textures/animation groups are the container's own, never
   *   touched or reinterpreted -- `this.animationGroups` exposes them
   *   as-is for a caller that wants to play one.
   * - Metadata: `metadata` (provider/sourceUrl/license/attribution/etc.,
   *   supplied by the caller -- this method never fetches or infers it)
   *   is retained on `this.modelMetadata` for later inspection
   *   (runtime.getEntity, license display, etc.).
   * - Clean disposal: the container reference is kept so `dispose()`
   *   below disposes the WHOLE loaded model (all meshes/materials/
   *   textures/skeletons/animation groups together, via the container's
   *   own dispose()) -- not just the wrapper transform node.
   *
   * Returns `{ ok: true, boundingBox: {min:[x,y,z], max:[x,y,z]} }` or
   * `{ ok: false, reason }` -- never throws for an empty/malformed
   * container (a load that produced zero meshes is a legitimate,
   * reportable outcome, not a framework bug).
   */
  attachModel(container, { babylon, preserveTransform = true, targetSize = null, metadata = null } = {}) {
    const roots = (container?.meshes || []).filter((m) => !m.parent)
      .concat((container?.transformNodes || []).filter((n) => !n.parent));
    if (roots.length === 0) return { ok: false, reason: "container_has_no_root_nodes" };

    // Real bug found live (2026-09-16): a fresh top-level `new
    // TransformNode(...)` intermittently evaluated to "undefined is not a
    // constructor" in the bundled build -- a circular-module-init-order
    // issue between TransformNode and Mesh/AbstractMesh in Babylon's own
    // graph (TransformNode is central enough to that graph that a NEW
    // top-level import binding can race its own class body's
    // initialization when esbuild bundles the cycle into one IIFE), not a
    // real logic bug. Avoided entirely: the model's own FIRST root node is
    // reused as the wrapper (guaranteed to already exist and be a real,
    // already-initialized TransformNode/Mesh instance, since it came from
    // the loader itself) instead of constructing a new one. Any
    // ADDITIONAL root nodes (a GLB with more than one root -- uncommon,
    // but real) are parented under that first one, same as they would
    // have been under a fresh wrapper.
    const wrapper = roots[0];
    const additionalRoots = roots.slice(1);
    if (preserveTransform && this.mesh) {
      wrapper.position.copyFrom(this.mesh.position);
      wrapper.rotation.copyFrom(this.mesh.rotation);
    }
    for (const root of additionalRoots) root.setParent(wrapper);

    // Real bounding-box math (mirrors library/controllers/orbit-camera's
    // own frameEntity/frameGroup implementation -- both independently need
    // "the true combined extent of a mesh hierarchy," neither guesses it).
    let min = null, max = null;
    for (const mesh of container.meshes || []) {
      mesh.computeWorldMatrix?.(true);
      const info = mesh.getBoundingInfo?.();
      if (!info) continue;
      min = min ? babylon.Vector3.Minimize(min, info.boundingBox.minimumWorld) : info.boundingBox.minimumWorld.clone();
      max = max ? babylon.Vector3.Maximize(max, info.boundingBox.maximumWorld) : info.boundingBox.maximumWorld.clone();
    }
    // `scaleFactor` (real bug found live, 2026-09-16): a caller that
    // ALSO drives this entity's scaling every frame for its own reasons
    // (a breathing/pulse animation, e.g. systems/breathing.js) has no way
    // to know what baseline scale THIS normalization just established --
    // its own `entity.mesh.scaling.set(s, s, s)` unconditionally
    // overwrites whatever scaleInPlace() below just set, every single
    // frame, fighting this normalization forever (confirmed live: the
    // model visibly flickered between its correctly-normalized size and
    // a near-1x native-GLB-units size, reading as "scaled beyond the
    // screen" depending on which system won that frame's race). Returned
    // so a caller can re-baseline whatever ELSE also touches this
    // entity's scale, instead of silently fighting it.
    let scaleFactor = 1;
    if (targetSize && min && max) {
      const longest = Math.max(max.x - min.x, max.y - min.y, max.z - min.z, 0.0001);
      scaleFactor = targetSize / longest;
      wrapper.scaling.scaleInPlace(scaleFactor);
    }

    // Real bug found live (2026-09-16): glTF's coordinate system is
    // right-handed; Babylon's default is left-handed, so its glTF loader
    // routinely bakes a negative Z (or X) scale into the imported
    // hierarchy to compensate -- confirmed live via a diagnostic
    // capability (meshScaling: [3.71, 3.71, -3.71], NOT a bug in the
    // scale-normalization above, which only ever multiplies by a
    // POSITIVE factor and so preserves whatever sign was already there).
    // Babylon compensates for that negative-determinant flip
    // automatically at IMPORT time by reversing each affected mesh's
    // winding order -- but that compensation is computed once, from the
    // mesh's state as the loader left it. This class of import has been
    // reported (Babylon.js issue tracker) to sometimes leave that
    // compensation inconsistent with materials sharing state across a
    // large multi-mesh hierarchy (67 child meshes here), which reads as
    // "the model is there (correct position/bounds/camera framing, all
    // independently confirmed via the same diagnostic) but doesn't
    // render" -- classic backface-culled, inside-out geometry, not a
    // missing/broken asset. Forcing double-sided rendering on every
    // material this container brought is the standard, pragmatic fix for
    // exactly this class of import-orientation issue -- a small,
    // universal perf trade-off (both triangle faces render) in exchange
    // for guaranteed correctness regardless of any single mesh's winding
    // state.
    for (const material of container.materials || []) {
      if (material) material.backFaceCulling = false;
    }

    // Real bug found live (2026-09-16): a glTF material with no explicit
    // metallic/roughness factors defaults to metallicFactor=1,
    // roughnessFactor=1 per the glTF 2.0 spec -- a rough metal. Nothing in
    // this runtime ever sets scene.environmentTexture/creates an IBL
    // source (confirmed: no environmentTexture/createDefaultEnvironment/
    // ReflectionProbe anywhere in this codebase), so a PBR material's
    // reflection/ambient term is always zero -- lit only by this preset's
    // direct point/hemispheric lights, a metallic=1 surface renders as
    // near-black. On a transparent overlay composited over a real desktop
    // photo, that reads as "nothing rendered" despite every other
    // diagnostic (position/scaling/vertex-count/backFaceCulling/alpha)
    // checking out -- because none of them inspect actual shading.
    // Forcing every PBR material this container brought to metallic=0 (lit
    // like a plain diffuse surface, matching how every OTHER material in
    // this runtime already renders) is the minimal fix -- adding a real
    // environment/IBL texture is the alternative but requires importing
    // CubeTexture into build-tools/entry.js and shipping an HDR asset, a
    // much heavier change for the same visual outcome here.
    for (const material of container.materials || []) {
      if (material && material.getClassName?.() === "PBRMaterial") {
        material.metallic = 0;
        material.roughness = 1;
      }
    }

    // Placeholder replaced -- old mesh (and only the old mesh's own
    // material/texture, never anything the container brought) is disposed
    // now that the real model is in place.
    if (this.mesh && typeof this.mesh.dispose === "function") this.mesh.dispose();

    this.mesh = wrapper;
    this._modelContainer = container;
    this.animationGroups = container.animationGroups || [];
    this.modelMetadata = metadata;
    this.fidelity = { class: "real-asset", note: metadata?.name || metadata?.id || null };
    this.world?._fidelityChanged?.();

    return {
      ok: true,
      boundingBox: min && max ? { min: [min.x, min.y, min.z], max: [max.x, max.y, max.z] } : null,
      scaleFactor,
    };
  }

  dispose() {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const component of this.components.values()) component.dispose();
    this.components.clear();
    // A real loaded model's own container owns every mesh/material/
    // texture/skeleton/animation group it brought in -- disposing the
    // container is the correct, complete cleanup (see attachModel()'s
    // header); disposing `this.mesh` alone would leak everything else.
    if (this._modelContainer) {
      this._modelContainer.dispose();
    } else if (this.mesh && typeof this.mesh.dispose === "function") {
      this.mesh.dispose();
    }
  }

  // Runtime Bridge introspection support (spec §10.1's runtime.getEntity) --
  // kept here, not bolted on externally, so it can never drift out of sync
  // with what an Entity actually is.
  describe() {
    const position = this.mesh?.position;
    const rotation = this.mesh?.rotation;
    const scaling = this.mesh?.scaling;
    return {
      id: this.id,
      hasMesh: Boolean(this.mesh),
      position: position ? { x: position.x, y: position.y, z: position.z } : null,
      // Added 2026-09-15 (agent end-to-end validation pass): position alone
      // couldn't distinguish "spinning in place" from "idle" for a purely
      // visual, non-positional behavior (a box's one-shot departure spin) --
      // an agent inspecting runtime.getEntity had no structural way to
      // confirm it without a screenshot. Generic (any entity's orientation
      // is the same tier of basic fact as its position), not specific to
      // the conveyor case that surfaced the gap.
      rotation: rotation ? { x: rotation.x, y: rotation.y, z: rotation.z } : null,
      // Added 2026-09-15 (respiratory-system second-composition test):
      // same reasoning as rotation above -- a scale-oscillation effect
      // (lungs "breathing") had no structural signal either. Same tier of
      // basic transform fact as position/rotation.
      scale: scaling ? { x: scaling.x, y: scaling.y, z: scaling.z } : null,
      fidelity: this.fidelity,
      components: [...this.components.keys()],
    };
  }
}

window.AppMageExperienceSDK = window.AppMageExperienceSDK || {};
window.AppMageExperienceSDK.Entity = Entity;
window.AppMageExperienceSDK.Component = Component;
