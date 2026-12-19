// Reusable library System: "library/systems/orbital" (Phase 4).
//
// PURPOSE: moves a set of registered entities along independent circular
// orbits around the World origin -- planets around a sun, electrons around
// a nucleus, satellites around anything. Speed is globally scaled by
// ctx.state.get("simSpeed") (defaults to 1) so a project can add one
// "faster/slower" capability that affects every orbiting entity at once.
//
// OPTIONS (per-entity, via registerOrbit): { radius, speed, angle?, tilt? }
//   radius: orbit radius from the origin.
//   speed:  angular velocity in radians/sec (at simSpeed=1).
//   angle:  starting angle in radians (default: random, so multiple
//           entities on the same orbit don't all start bunched together).
//   tilt:   orbital-plane tilt in radians (0 = flat on XZ plane) -- lets
//           several orbit "shells" not overlap visually (see
//           default-project/src/entrypoints/atom.js's electrons).
//
// LIFECYCLE: create(ctx) -> instance; registerOrbit/unregisterOrbit any
// time after; update(dt) runs automatically once installed into a World
// (world.installSystem + instance.start()). dispose() is a no-op (holds no
// external resources beyond the orbits Map itself).
//
// STATE: serializeState()/restoreState() round-trip the entire orbits Map
// as plain {radius, speed, angle, tilt} tuples -- no engine objects, no
// closures -- so `runtime.reloadModule` can hot-swap this System's source
// and resume every orbit exactly where it left off (confirmed live).
//
// Uses the frozen reloadable-module ABI (see sdk/module-loader.js's header
// for the full contract): everything lives inside defineModule()'s
// function properties, including the `class` itself -- nothing is declared
// at this file's top level, so reloading this exact file any number of
// times can never hit a global-scope redeclaration error.
AppMageExperience.defineModule({
  id: "library/systems/orbital",

  create(ctx) {
    class OrbitSystem extends AppMageExperienceSDK.System {
      constructor() {
        super();
        this.orbits = new Map(); // entityId -> { radius, speed, angle, tilt }
      }

      registerOrbit(entityId, { radius, speed, angle, tilt = 0 }) {
        this.orbits.set(entityId, {
          radius,
          speed,
          angle: angle ?? Math.random() * Math.PI * 2,
          tilt,
        });
      }

      unregisterOrbit(entityId) {
        this.orbits.delete(entityId);
      }

      update(dtSeconds) {
        const simSpeed = this.world?.ctx?.state.get("simSpeed") ?? 1;
        for (const [entityId, orbit] of this.orbits) {
          const entity = this.world.getEntity(entityId);
          if (!entity?.mesh) continue;
          orbit.angle += orbit.speed * simSpeed * dtSeconds;
          const x = Math.cos(orbit.angle) * orbit.radius;
          const z = Math.sin(orbit.angle) * orbit.radius;
          entity.mesh.position.x = x;
          entity.mesh.position.y = orbit.tilt ? z * Math.sin(orbit.tilt) : 0;
          entity.mesh.position.z = orbit.tilt ? z * Math.cos(orbit.tilt) : z;
          entity.mesh.rotation.y += 0.6 * simSpeed * dtSeconds;
        }
      }

      serializeState() {
        return { orbits: [...this.orbits.entries()] };
      }

      restoreState(state) {
        if (!state || !Array.isArray(state.orbits)) {
          throw new Error("OrbitSystem.restoreState: incompatible state shape");
        }
        this.orbits = new Map(state.orbits);
      }
    }
    return new OrbitSystem();
  },

  dispose(instance) {
    instance.dispose?.();
  },

  serializeState(instance) {
    return instance.serializeState();
  },

  restoreState(instance, state) {
    instance.restoreState(state);
  },
});
