// Reusable library Controller: "library/controllers/OrbitCameraController"
// (Phase 4).
//
// PURPOSE: the smooth camera-focus behavior every earlier Experience wrote
// inline (see the original solar-system.js `focusOn` capability) -- generalized
// into one reusable controller wrapping the ArcRotateCamera every Experience
// already gets for free from the runtime host.
//
// USAGE (from an entrypoint's mount(ctx)):
//   const { definition } = await ctx.loadModule("library/controllers/orbit-camera");
//   const cameraController = definition.create(ctx);
//   cameraController.attach(ctx, ctx.scene.activeCamera);
//   ctx.registerCapability("focusOn", (entityId, radius) => cameraController.focus(world.getEntity(entityId), radius));
//
// OPTIONS: none at construction -- focus()/follow() take their parameters
// per-call, since a camera controller's target changes constantly by
// design (that's the whole point of it).
//
// LIFECYCLE: attach(ctx, camera) before first use; update(dtSeconds) must
// be called once per frame (an entrypoint typically does this via its own
// world.update hook, or by registering it as a System-like object -- this
// controller does not register itself, callers stay in control of when it
// ticks). detach() clears references; call it when abandoning the
// controller (not required on session teardown -- World.dispose() already
// releases everything).
//
// STATE: no serializeState/restoreState -- an in-flight camera transition
// is not meaningful to preserve across a hot reload of THIS controller
// (the camera itself is not this controller's ABI's state; that's
// composition-first: camera position lives on the Babylon Camera object,
// not duplicated here).
AppMageExperience.defineModule({
  id: "library/controllers/orbit-camera",

  create(ctx) {
    class OrbitCameraController extends AppMageExperienceSDK.Controller {
      attach(context, camera) {
        super.attach(context, camera);
        this._transition = null;
      }

      /** Smoothly moves the camera to look at `entity` at `radius` distance, over `durationSec`. */
      focus(entity, radius = 3, durationSec = 0.8) {
        if (!entity?.mesh) return { ok: false, reason: "entity_has_no_mesh" };
        const camera = this.target;
        const targetPos = entity.mesh.position.clone();
        const startTarget = camera.target.clone();
        const startRadius = camera.radius;
        let t = 0;
        this._transition = { targetPos, startTarget, startRadius, radius, durationSec, t };
        return { ok: true };
      }

      /**
       * Automatic framing helper (item 10 of the 2026-09-16 UX pass): so an
       * agent/entrypoint never has to hand-guess camera coordinates. Three
       * entry points sharing one implementation (_frameBoundingBox below):
       * frameEntity (one mesh), frameGroup (several), frameWorldBounds (the
       * whole live World). All compute a real Babylon bounding box via
       * getBoundingInfo()/getHierarchyBoundingVectors() -- never a hardcoded
       * guess -- and reuse the same smooth focus() transition machinery
       * above (so callers get one consistent "did it start" contract and
       * one place that advances it, ctx.scheduler.invalidate() included).
       */
      frameEntity(entity, { paddingFactor = 1.6, durationSec = 0.8 } = {}) {
        if (!entity?.mesh) return { ok: false, reason: "entity_has_no_mesh" };
        return this._frameMeshes([entity.mesh], { paddingFactor, durationSec });
      }

      frameGroup(entities, { paddingFactor = 1.6, durationSec = 0.8 } = {}) {
        const meshes = (entities || []).map((e) => e?.mesh).filter(Boolean);
        if (meshes.length === 0) return { ok: false, reason: "no_entities_with_mesh" };
        return this._frameMeshes(meshes, { paddingFactor, durationSec });
      }

      /** Frames every entity currently in `world` -- the "just show me the whole scene" default an overlay/object-centric entrypoint mounts with. */
      frameWorldBounds(world, { paddingFactor = 1.6, durationSec = 0.8 } = {}) {
        const meshes = [...(world?.entities?.values() || [])].map((e) => e?.mesh).filter(Boolean);
        if (meshes.length === 0) return { ok: false, reason: "world_has_no_meshes" };
        return this._frameMeshes(meshes, { paddingFactor, durationSec });
      }

      /**
       * Shared implementation: real Babylon bounding-box math, combined
       * and padded, not a guess. `paddingFactor` >1 backs the camera off
       * beyond the tight fit (1.6 = 60% margin) -- the "sensible padding"
       * item 10 asks for.
       *
       * Real bug found live (2026-09-16): this used to read each mesh's
       * OWN `getBoundingInfo()` only -- correct for a flat procedural
       * mesh, but WRONG for a real loaded model's wrapper node (see
       * entity.attachModel()), which is very often an empty root/
       * "Scene"/"Armature" node with NO geometry of its own -- all the
       * real geometry lives in its CHILDREN. Framing on that wrapper's
       * own (near-zero-size) bounding info collapsed `radius` to almost
       * nothing, and the camera transition visibly flew nearly to the
       * origin/through the geometry in well under a second -- confirmed
       * live. `getHierarchyBoundingVectors(true)` (a real Babylon API
       * built exactly for this) includes every descendant mesh, which is
       * what "frame this entity" has to mean once an entity's mesh can be
       * a whole hierarchy, not just one leaf mesh.
       */
      _frameMeshes(meshes, { paddingFactor, durationSec }) {
        const { Vector3 } = this.ctx.babylon;
        let min = null, max = null;
        for (const mesh of meshes) {
          mesh.computeWorldMatrix?.(true);
          let meshMin, meshMax;
          if (typeof mesh.getHierarchyBoundingVectors === "function") {
            const bounds = mesh.getHierarchyBoundingVectors(true);
            meshMin = bounds.min;
            meshMax = bounds.max;
          } else {
            const info = mesh.getBoundingInfo?.();
            if (!info) continue;
            meshMin = info.boundingBox.minimumWorld;
            meshMax = info.boundingBox.maximumWorld;
          }
          min = min ? Vector3.Minimize(min, meshMin) : meshMin.clone();
          max = max ? Vector3.Maximize(max, meshMax) : meshMax.clone();
        }
        if (!min || !max) return { ok: false, reason: "no_bounding_info" };

        const center = min.add(max).scale(0.5);
        const extent = max.subtract(min);
        const diagonal = Math.max(extent.length(), 0.05); // floor avoids a zero-size/degenerate radius for a single point-like mesh
        const radius = (diagonal / 2) * paddingFactor;

        const camera = this.target;
        const startTarget = camera.target.clone();
        const startRadius = camera.radius;
        this._transition = { targetPos: center, startTarget, startRadius, radius, durationSec, t: 0 };
        return { ok: true, center: [center.x, center.y, center.z], radius };
      }

      /** Call once per frame (see module header) -- advances any in-flight focus() transition. */
      update(dtSeconds) {
        if (!this._transition) return;
        const tr = this._transition;
        // Real bug found live (2026-09-16): `durationSec: 0` (used
        // throughout this codebase to mean "snap immediately," e.g.
        // overlay-scene.js's own initial framing call) relies on
        // `dtSeconds / 0` producing `Infinity` so `Math.min(1, tr.t)`
        // clamps to 1 on the very first tick. That holds UNLESS the
        // very first update() call's `dtSeconds` is ALSO exactly 0 (a
        // real, common case: an engine's first-ever getDeltaTime() often
        // reads 0 before any real frame time has been measured) --
        // `0 / 0 = NaN`, `Math.min(1, NaN) = NaN`, and `NaN >= 1` is
        // `false`, so the transition never completes and permanently
        // poisons `camera.target`/`camera.radius` with NaN forever after
        // (confirmed live: a solar-system Experience rendered as a flat
        // clear-color rectangle, every entity's own position/rotation
        // reading back correct, only the camera itself corrupted).
        // Guarding `durationSec <= 0` explicitly, rather than leaning on
        // division to produce the right edge-case value, fixes this for
        // every caller of focus()/frameEntity()/frameGroup()/
        // frameWorldBounds() at once.
        const k = tr.durationSec <= 0 ? 1 : Math.min(1, (tr.t += dtSeconds / tr.durationSec));
        const camera = this.target;
        camera.target = this._lerpVector3(tr.startTarget, tr.targetPos, k);
        camera.radius = tr.startRadius + (tr.radius - tr.startRadius) * k;
        this.ctx?.scheduler?.invalidate();
        if (k >= 1) this._transition = null;
      }

      _lerpVector3(a, b, k) {
        const Vector3 = this.ctx.babylon.Vector3;
        return Vector3.Lerp ? Vector3.Lerp(a, b, k) : { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, z: a.z + (b.z - a.z) * k };
      }

      get isTransitioning() {
        return this._transition !== null;
      }
    }
    return new OrbitCameraController();
  },

  dispose(instance) { instance.detach(); },
});
