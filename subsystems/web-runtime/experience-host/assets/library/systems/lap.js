// Reusable library System: "library/systems/lap" (Phase 4 -- Racing).
//
// PURPOSE: lap counting + timing + race completion, composed on TOP of
// library/systems/checkpoint rather than duplicating enter-detection --
// this system looks up the checkpoint system fresh each tick via
// `this.world.systems.get("CheckpointSystem")` (see checkpoint.js's
// header for why: independent hot-reloadability) and polls its
// drainCompletions() queue for this racer's id. It has no idea how a
// "completion" is detected -- only that CheckpointSystem reports one per
// full course lap.
//
// OPTIONS (per racer, via registerRacer): { totalLaps?: number (default 3) }
//
// LIFECYCLE: registerRacer(racerId, opts) once; update(dt) (automatic)
// advances currentLap each time CheckpointSystem reports a completion for
// that racer, records lap time, and sets raceComplete once currentLap
// exceeds totalLaps.
//
// STATE: fully serializable -- currentLap/lapTimes/elapsed/raceComplete
// are all plain data; the CheckpointSystem reference is never stored (see
// above), so there is nothing non-serializable to lose on reload.
AppMageExperience.defineModule({
  id: "library/systems/lap",

  create(ctx) {
    class LapSystem extends AppMageExperienceSDK.System {
      constructor() {
        super();
        this.racers = new Map(); // racerId -> { totalLaps, currentLap, lapTimes, elapsed, lapStartElapsed, raceComplete }
      }

      registerRacer(racerId, { totalLaps = 3 } = {}) {
        this.racers.set(racerId, { totalLaps, currentLap: 1, lapTimes: [], elapsed: 0, lapStartElapsed: 0, raceComplete: false });
      }

      reset(racerId) {
        const r = this.racers.get(racerId);
        if (!r) return;
        r.currentLap = 1; r.lapTimes = []; r.elapsed = 0; r.lapStartElapsed = 0; r.raceComplete = false;
      }

      getStatus(racerId) {
        const r = this.racers.get(racerId);
        if (!r) return null;
        return { currentLap: r.currentLap, totalLaps: r.totalLaps, lapTimes: [...r.lapTimes], raceComplete: r.raceComplete };
      }

      update(dtSeconds) {
        const checkpointSystem = this.world.systems.get("CheckpointSystem");
        if (!checkpointSystem) return;
        const completions = checkpointSystem.drainCompletions();
        for (const [racerId, r] of this.racers) {
          r.elapsed += dtSeconds;
          if (r.raceComplete) continue;
          if (completions.includes(racerId)) {
            r.lapTimes.push(r.elapsed - r.lapStartElapsed);
            r.lapStartElapsed = r.elapsed;
            if (r.currentLap >= r.totalLaps) r.raceComplete = true;
            else r.currentLap += 1;
          }
        }
      }

      serializeState() {
        return { racers: [...this.racers.entries()] };
      }

      restoreState(state) {
        if (!state || !Array.isArray(state.racers)) {
          throw new Error("LapSystem.restoreState: incompatible state shape");
        }
        this.racers = new Map(state.racers);
      }
    }
    return new LapSystem();
  },

  dispose(instance) { instance.racers?.clear(); },
  serializeState(instance) { return instance.serializeState(); },
  restoreState(instance, state) { instance.restoreState(state); },
});
