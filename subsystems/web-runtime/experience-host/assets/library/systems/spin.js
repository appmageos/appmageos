// Reusable library System: "library/systems/spin" (Phase 4).
//
// PURPOSE: continuous self-rotation for any registered entity -- decorative
// spin, a planet's own rotation (distinct from its orbit), a slowly turning
// product-showcase object. Deliberately separate from library/systems/
// orbital: an entity can use one, both, or neither.
//
// OPTIONS (per-entity, via registerSpin): { axis?: "x"|"y"|"z", speed }
//   axis:  which local axis to rotate around (default "y").
//   speed: angular velocity in radians/sec (scaled by ctx.state's
//          "simSpeed" the same way library/systems/orbital is, so a single
//          project-level speed capability affects both consistently).
//
// STATE: serializeState()/restoreState() round-trip the spins Map as plain
// {axis, speed} tuples.
AppMageExperience.defineModule({
  id: "library/systems/spin",

  create(ctx) {
    class SpinSystem extends AppMageExperienceSDK.System {
      constructor() {
        super();
        this.spins = new Map(); // entityId -> { axis, speed }
      }

      registerSpin(entityId, { axis = "y", speed }) {
        this.spins.set(entityId, { axis, speed });
      }

      unregisterSpin(entityId) {
        this.spins.delete(entityId);
      }

      update(dtSeconds) {
        const simSpeed = this.world?.ctx?.state.get("simSpeed") ?? 1;
        for (const [entityId, spin] of this.spins) {
          const entity = this.world.getEntity(entityId);
          if (!entity?.mesh) continue;
          entity.mesh.rotation[spin.axis] += spin.speed * simSpeed * dtSeconds;
        }
      }

      serializeState() {
        return { spins: [...this.spins.entries()] };
      }

      restoreState(state) {
        if (!state || !Array.isArray(state.spins)) {
          throw new Error("SpinSystem.restoreState: incompatible state shape");
        }
        this.spins = new Map(state.spins);
      }
    }
    return new SpinSystem();
  },

  dispose(instance) { instance.dispose?.(); },
  serializeState(instance) { return instance.serializeState(); },
  restoreState(instance, state) { instance.restoreState(state); },
});
