// Reusable library System: "library/systems/path-motion" (Phase 5, added
// building a factory/conveyor-line Experience -- genuinely missing before
// this: library/systems/orbital only does circular motion around the
// World origin; nothing here moved an entity along an arbitrary ordered
// sequence of waypoints in a straight line). Generic beyond conveyors --
// any Experience needing an object to travel a fixed route (guided tours,
// elevators, patrol paths, delivery drones, assembly lines) can reuse this
// instead of hand-rolling per-frame lerp math.
//
// OPTIONS (per-entity, via registerRoute): { speed, loop?, startPaused? }
//   speed: units/sec along the route (constant, not eased per segment).
//   loop:  when the last waypoint is reached, wrap back to the first
//          instead of stopping there (default false -- stops at the end).
//   startPaused: registers the route already paused (default false).
//
// PAUSE/SPEED: per-entity via setPaused(entityId, bool)/setSpeed(entityId,
// v), or for every registered route at once via setPausedAll/setSpeedAll
// (the common "pause the whole conveyor" / "slow the whole line down"
// case) -- a project doesn't need to loop over its own entity list to do
// either.
//
// STATUS (getStatus(entityId)): { waypointIndex, segmentProgress (0..1),
// waypointCount, paused, atEnd, speed } -- a project polls this instead of
// registering callbacks (registering callbacks would put non-serializable
// functions inside per-route state, breaking runtime.reloadModule's state
// round-trip -- see below). "atEnd" is true once a non-looping route has
// reached its final waypoint and stays there; "currently between waypoint
// N and N+1" is exactly `waypointIndex === N`.
//
// STATE: serializeState()/restoreState() round-trip the entire routes Map
// as plain {waypoints, index, t, speed, loop, paused} tuples -- no engine
// objects, no closures -- so `runtime.reloadModule` can hot-swap this
// System's source (e.g. adding easing) and resume every route exactly
// where it left off.
//
// Uses the frozen reloadable-module ABI (see sdk/module-loader.js's header
// for the full contract): everything lives inside defineModule()'s
// function properties, including the `class` itself.
AppMageExperience.defineModule({
  id: "library/systems/path-motion",

  create(ctx) {
    class PathMotionSystem extends AppMageExperienceSDK.System {
      constructor() {
        super();
        this.routes = new Map(); // entityId -> { waypoints, index, t, speed, loop, paused }
      }

      registerRoute(entityId, waypoints, { speed = 1, loop = false, startPaused = false } = {}) {
        if (!Array.isArray(waypoints) || waypoints.length < 2) {
          throw new Error("PathMotionSystem.registerRoute: waypoints needs at least 2 points");
        }
        this.routes.set(entityId, { waypoints, index: 0, t: 0, speed, loop, paused: startPaused });
      }

      unregisterRoute(entityId) {
        this.routes.delete(entityId);
      }

      setPaused(entityId, paused) {
        const r = this.routes.get(entityId);
        if (r) r.paused = paused;
      }

      setPausedAll(paused) {
        for (const r of this.routes.values()) r.paused = paused;
      }

      setSpeed(entityId, speed) {
        const r = this.routes.get(entityId);
        if (r) r.speed = speed;
      }

      setSpeedAll(speed) {
        for (const r of this.routes.values()) r.speed = speed;
      }

      getStatus(entityId) {
        const r = this.routes.get(entityId);
        if (!r) return null;
        return {
          waypointIndex: r.index,
          segmentProgress: r.t,
          waypointCount: r.waypoints.length,
          paused: r.paused,
          atEnd: !r.loop && r.index >= r.waypoints.length - 1,
          speed: r.speed,
        };
      }

      listEntityIds() {
        return [...this.routes.keys()];
      }

      update(dtSeconds) {
        for (const [entityId, r] of this.routes) {
          if (r.paused) continue;
          const entity = this.world.getEntity(entityId);
          if (!entity?.mesh) continue;
          if (r.index >= r.waypoints.length - 1) {
            if (r.loop) { r.index = 0; r.t = 0; } else { continue; }
          }
          const a = r.waypoints[r.index];
          const b = r.waypoints[r.index + 1];
          const dx = b[0] - a[0];
          const dy = (b[1] ?? 0) - (a[1] ?? 0);
          const dz = b[2] - a[2];
          const segLen = Math.hypot(dx, dy, dz) || 1e-6;
          r.t += (r.speed * dtSeconds) / segLen;
          while (r.t >= 1) {
            r.t -= 1;
            r.index += 1;
            if (r.index >= r.waypoints.length - 1) {
              if (r.loop) { r.index = 0; } else { r.t = 0; break; }
            }
          }
          const cur = r.waypoints[r.index];
          const next = r.waypoints[r.index + 1] || cur;
          entity.mesh.position.x = cur[0] + (next[0] - cur[0]) * r.t;
          entity.mesh.position.y = (cur[1] ?? 0) + ((next[1] ?? 0) - (cur[1] ?? 0)) * r.t;
          entity.mesh.position.z = cur[2] + (next[2] - cur[2]) * r.t;
        }
      }

      serializeState() {
        return { routes: [...this.routes.entries()] };
      }

      restoreState(state) {
        if (!state || !Array.isArray(state.routes)) {
          throw new Error("PathMotionSystem.restoreState: incompatible state shape");
        }
        this.routes = new Map(state.routes);
      }
    }
    return new PathMotionSystem();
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
