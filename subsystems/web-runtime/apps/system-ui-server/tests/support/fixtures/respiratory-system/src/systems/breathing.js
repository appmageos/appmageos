// Project System: "systems/breathing" -- sinusoidal scale-oscillation for
// registered lung entities, driven by a configurable breathing speed.
// Reloadable (AppMage Experience module ABI). Generic mechanism (scale a
// mesh in/out on a sine wave, report which half of the cycle it's in) --
// NOT promoted to the shared library this pass (per the explicit "only
// promote when genuinely reusable beyond this one demo, don't force it"
// instruction); kept project-local. A future project needing the same
// "pulse/throb" effect (a heartbeat indicator, a breathing UI cue) would
// be the actual signal to promote this, not building it speculatively now.
AppMageExperience.defineModule({
  id: "systems/breathing",

  create(ctx) {
    const { Color3 } = ctx.babylon;

    class BreathingSystem extends AppMageExperienceSDK.System {
      constructor() {
        super();
        this.lungs = new Map(); // entityId -> { baseScale, amplitude }
        this.speed = 0.25; // breathing cycles per second (1 cycle = one full inhale+exhale)
        this._t = 0;
        this._lastPhase = "inhale";
      }

      registerLung(entityId, { baseScale = 1, amplitude = 0.35 } = {}) {
        this.lungs.set(entityId, { baseScale, amplitude });
      }

      setSpeed(speed) {
        this.speed = Math.max(0.01, speed);
      }

      getPhase() {
        const cyclePos = (this._t * this.speed) % 1; // 0..1 across one full cycle
        const phase = cyclePos < 0.5 ? "inhale" : "exhale";
        return { phase, cyclePos, speed: this.speed };
      }

      update(dtSeconds) {
        this._t += dtSeconds;
        const { phase, cyclePos } = this.getPhase();
        this._lastPhase = phase;
        // sin(0)=0 (empty) -> sin(pi/2)=1 (full) at cyclePos=0.25 (mid-inhale)
        // -> sin(pi)=0 (empty) at cyclePos=0.5 (exhale complete)... a full
        // sine cycle over cyclePos in [0,1) maps naturally to one
        // inhale+exhale breath.
        const scaleFactor = Math.sin(cyclePos * Math.PI * 2 - Math.PI / 2); // -1..1, starts at -1 (empty)
        for (const [entityId, lung] of this.lungs) {
          const entity = this.world.getEntity(entityId);
          if (!entity?.mesh) continue;
          const s = lung.baseScale + lung.amplitude * ((scaleFactor + 1) / 2); // baseScale..baseScale+amplitude
          entity.mesh.scaling.set(s, s, s);
          if (entity.mesh.material) {
            entity.mesh.material.emissiveColor = phase === "inhale" ? new Color3(0.15, 0.35, 0.55) : new Color3(0.45, 0.2, 0.15);
          }
        }
      }

      serializeState() {
        return { lungs: [...this.lungs.entries()], speed: this.speed, t: this._t };
      }

      restoreState(state) {
        if (!state || !Array.isArray(state.lungs)) {
          throw new Error("BreathingSystem.restoreState: incompatible state shape");
        }
        this.lungs = new Map(state.lungs);
        this.speed = state.speed;
        this._t = state.t;
      }
    }
    return new BreathingSystem();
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
