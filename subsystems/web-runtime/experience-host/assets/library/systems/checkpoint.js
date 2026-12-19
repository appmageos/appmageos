// Reusable library System: "library/systems/checkpoint" (Phase 4 --
// Racing, but generic enough for obstacle courses/guided routes/training
// simulations too).
//
// PURPOSE: ordered checkpoint-sequence tracking for any number of
// independent "racers" (a racer is just an id + an entity to watch --
// nothing here assumes "vehicle"). Enter detection is a simple XZ-plane
// radius check against the racer's entity position each frame.
//
// OPTIONS (per racer, via defineCourse): checkpoints: [{id, position:[x,y,z], radius?}]
// (radius defaults to 1.5 world units).
//
// LIFECYCLE: defineCourse(racerId, entityId, checkpoints) once; update(dt)
// (automatic once installed) advances currentIndex when the racer's
// entity enters the NEXT expected checkpoint's radius. Touching any OTHER
// checkpoint out of order does NOT advance -- it's counted as an invalid
// attempt (getStatus().invalidAttempts), the generic "invalid sequence
// detection" requirement. Reaching the last checkpoint pushes the racerId
// onto an internal completions queue (drainCompletions()) and wraps back
// to index 0 so the SAME course can be driven again next lap -- this
// system does not know what a "lap" is; library/systems/lap composes with
// this by polling drainCompletions(), not by duplicating this logic.
//
// COMPOSITION NOTE: other systems that need this one (LapSystem,
// RespawnSystem) look it up fresh each call via
// `this.world.systems.get("CheckpointSystem")` rather than storing a
// direct object reference -- that's what makes each of these four modules
// independently hot-reloadable without dangling references to a
// pre-reload instance of another one.
AppMageExperience.defineModule({
  id: "library/systems/checkpoint",

  create(ctx) {
    class CheckpointSystem extends AppMageExperienceSDK.System {
      constructor() {
        super();
        this.racers = new Map(); // racerId -> { entityId, checkpoints, currentIndex, invalidAttempts }
        this._completions = [];
      }

      defineCourse(racerId, entityId, checkpoints) {
        this.racers.set(racerId, { entityId, checkpoints, currentIndex: 0, invalidAttempts: 0 });
      }

      reset(racerId) {
        const r = this.racers.get(racerId);
        if (r) { r.currentIndex = 0; r.invalidAttempts = 0; }
      }

      getStatus(racerId) {
        const r = this.racers.get(racerId);
        if (!r) return null;
        return {
          currentIndex: r.currentIndex,
          currentCheckpoint: r.currentIndex > 0 ? r.checkpoints[r.currentIndex - 1].id : null,
          nextCheckpoint: r.checkpoints[r.currentIndex]?.id ?? null,
          invalidAttempts: r.invalidAttempts,
          totalCheckpoints: r.checkpoints.length,
        };
      }

      drainCompletions() {
        const completions = this._completions;
        this._completions = [];
        return completions;
      }

      update(_dtSeconds) {
        for (const [racerId, r] of this.racers) {
          const entity = this.world.getEntity(r.entityId);
          if (!entity?.mesh || r.checkpoints.length === 0) continue;
          const next = r.checkpoints[r.currentIndex];
          const dist = this._flatDistance(entity.mesh.position, next.position);
          if (dist <= (next.radius ?? 1.5)) {
            r.currentIndex += 1;
            if (r.currentIndex >= r.checkpoints.length) {
              this._completions.push(racerId);
              r.currentIndex = 0;
            }
            continue;
          }
          // Only checkpoints AHEAD of the expected one count as an "invalid
          // sequence" attempt (skipping ahead out of order). A checkpoint
          // already passed is deliberately excluded here -- confirmed live:
          // a vehicle takes several frames to fully exit the just-passed
          // checkpoint's own radius (radius 2.5 / ~0.14 units per frame at
          // speed 9 == ~35 frames), and without this exclusion every one of
          // those frames re-flagged the checkpoint it just correctly
          // completed as an "invalid" touch.
          for (let i = r.currentIndex + 1; i < r.checkpoints.length; i++) {
            const cp = r.checkpoints[i];
            if (this._flatDistance(entity.mesh.position, cp.position) <= (cp.radius ?? 1.5)) {
              r.invalidAttempts += 1;
              break;
            }
          }
        }
      }

      _flatDistance(pos, target) {
        const dx = pos.x - target[0];
        const dz = pos.z - target[2];
        return Math.sqrt(dx * dx + dz * dz);
      }

      serializeState() {
        return { racers: [...this.racers.entries()] };
      }

      restoreState(state) {
        if (!state || !Array.isArray(state.racers)) {
          throw new Error("CheckpointSystem.restoreState: incompatible state shape");
        }
        this.racers = new Map(state.racers);
      }
    }
    return new CheckpointSystem();
  },

  dispose(instance) { instance.racers?.clear(); },
  serializeState(instance) { return instance.serializeState(); },
  restoreState(instance, state) { instance.restoreState(state); },
});
