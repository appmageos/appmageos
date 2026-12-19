// Reusable library System: "library/systems/respawn" (Phase 4). Deliberately
// NOT racing-specific -- a generic "put this entity back at a known-good
// place, with a safe orientation, optionally after a delay" primitive.
// Composes with library/systems/checkpoint (looked up fresh via
// `this.world.systems.get("CheckpointSystem")`, same pattern as
// library/systems/lap) for "respawn at last valid checkpoint" -- that
// composition is optional, not required, so this system works standalone
// for anything that just needs fixed spawn points (a platformer, a
// training simulation, anything).
//
// OPTIONS: registerSpawnPoint(id, position, headingRad?) any number of times.
// registerRacer(racerId, { entityId, controllerName?, defaultSpawnPointId? })
//   -- controllerName is the World.systems key of a controller exposing
//   reset(position, headingRad) (e.g. "VehicleController"); if omitted,
//   this system repositions entity.mesh directly instead.
//
// LIFECYCLE: respawn(racerId, { mode: "spawnPoint"|"lastCheckpoint",
// spawnPointId?, delaySec? }) -> queues (or immediately performs, if
// delaySec is 0/omitted) the reset. update(dt) advances any pending delay
// countdowns -- delay is frame-driven, not a raw setTimeout, so it stays
// safe across dispose/hot-reload (see library/systems/emitter's header for
// the same reasoning).
//
// STATE: serializes spawn points + racer registrations (all plain data);
// pending delayed respawns are intentionally NOT preserved across a reload
// (an in-flight delay countdown is not meaningful to resume, the same
// documented simplification library/systems/emitter makes for particles).
AppMageExperience.defineModule({
  id: "library/systems/respawn",

  create(ctx) {
    class RespawnSystem extends AppMageExperienceSDK.System {
      constructor() {
        super();
        this.spawnPoints = new Map(); // id -> { position, heading }
        this.racers = new Map(); // racerId -> { entityId, controllerName, defaultSpawnPointId }
        this._pending = []; // { racerId, mode, spawnPointId, remaining }
      }

      registerSpawnPoint(id, position, headingRad = 0) {
        this.spawnPoints.set(id, { position, heading: headingRad });
      }

      registerRacer(racerId, { entityId, controllerName = null, defaultSpawnPointId = null }) {
        this.racers.set(racerId, { entityId, controllerName, defaultSpawnPointId });
      }

      respawn(racerId, { mode = "spawnPoint", spawnPointId = null, delaySec = 0 } = {}) {
        if (delaySec > 0) {
          this._pending.push({ racerId, mode, spawnPointId, remaining: delaySec });
          return { ok: true, queued: true, delaySec };
        }
        return this._performRespawn(racerId, mode, spawnPointId);
      }

      update(dtSeconds) {
        for (let i = this._pending.length - 1; i >= 0; i--) {
          const p = this._pending[i];
          p.remaining -= dtSeconds;
          if (p.remaining <= 0) {
            this._performRespawn(p.racerId, p.mode, p.spawnPointId);
            this._pending.splice(i, 1);
          }
        }
      }

      _performRespawn(racerId, mode, spawnPointId) {
        const racer = this.racers.get(racerId);
        if (!racer) return { ok: false, reason: "racer_not_registered" };

        let target = null;
        if (mode === "lastCheckpoint") {
          const checkpointSystem = this.world.systems.get("CheckpointSystem");
          const status = checkpointSystem?.getStatus(racerId);
          const checkpoints = checkpointSystem?.racers?.get(racerId)?.checkpoints;
          if (status?.currentCheckpoint && checkpoints) {
            const cp = checkpoints.find((c) => c.id === status.currentCheckpoint);
            if (cp) target = { position: cp.position, heading: cp.heading ?? 0 };
          }
        }
        if (!target) {
          const spawnPoint = this.spawnPoints.get(spawnPointId || racer.defaultSpawnPointId);
          if (!spawnPoint) return { ok: false, reason: "no_spawn_point" };
          target = spawnPoint;
        }

        if (racer.controllerName) {
          const controller = this.world.systems.get(racer.controllerName);
          if (controller?.reset) {
            controller.reset(target.position, target.heading);
            return { ok: true, position: target.position, heading: target.heading };
          }
        }
        const entity = this.world.getEntity(racer.entityId);
        if (entity?.mesh) {
          entity.mesh.position.x = target.position[0];
          entity.mesh.position.y = target.position[1] ?? entity.mesh.position.y;
          entity.mesh.position.z = target.position[2];
          entity.mesh.rotation.y = target.heading ?? 0;
        }
        return { ok: true, position: target.position, heading: target.heading };
      }

      serializeState() {
        return { spawnPoints: [...this.spawnPoints.entries()], racers: [...this.racers.entries()] };
      }

      restoreState(state) {
        if (!state || !Array.isArray(state.spawnPoints) || !Array.isArray(state.racers)) {
          throw new Error("RespawnSystem.restoreState: incompatible state shape");
        }
        this.spawnPoints = new Map(state.spawnPoints);
        this.racers = new Map(state.racers);
      }
    }
    return new RespawnSystem();
  },

  dispose(instance) { instance.spawnPoints?.clear(); instance.racers?.clear(); },
  serializeState(instance) { return instance.serializeState(); },
  restoreState(instance, state) { instance.restoreState(state); },
});
