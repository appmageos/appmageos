// Project System: "systems/conveyor" -- factory conveyor-line orchestration
// for the factory-conveyor entrypoint. Reloadable (AppMage Experience
// module ABI) -- boxes are real World Entities it creates itself (so
// runtime.getWorldState/listEntities show them structurally, unlike
// library/systems/emitter's disposable un-Entity'd particles, which are
// deliberately not meaningful individually -- boxes here ARE), moved by
// composing the shared library/systems/path-motion System (looked up
// fresh via world.systems.get() every call, never a stored reference, so
// this module and path-motion stay independently hot-reloadable -- same
// pattern as library/systems/lap composing with checkpoint).
//
// ROUTE SEMANTICS: route = [inputPos, processingPos, outputPos] (3
// waypoints, 2 segments). A box's PathMotionSystem waypointIndex is 0
// while traveling input->processing, 1 while traveling
// processing->output. The transition 0->1 is therefore exactly "the box
// has arrived at and is now leaving the processing station" -- used both
// to mark it "currently being processed" (a timed highlight, since
// path-motion itself has no waypoint-dwell concept) and as the hook point
// for a "processed boxes spin once on departure" feature (v2 of this file).
AppMageExperience.defineModule({
  id: "systems/conveyor",

  create(ctx) {
    const { MeshBuilder, StandardMaterial, Color3 } = ctx.babylon;
    const Entity = AppMageExperienceSDK.Entity;

    class ConveyorSystem extends AppMageExperienceSDK.System {
      constructor() {
        super();
        this.route = null;
        this.spawnIntervalSec = 2.5;
        this.spawnTimer = 0;
        this.speed = 1.5;
        this.paused = false;
        this.boxIds = [];
        this._lastIndex = new Map(); // boxId -> last-seen waypointIndex
        this._nextBoxNum = 1;
        this.currentlyProcessedId = null;
        this._clock = 0;
        this._processedUntil = 0;
        this.processingHighlightSec = 1.2;
        this._spinning = new Map(); // boxId -> radians remaining (v2: spin once on departure from processing)
        this.spinRateRadPerSec = Math.PI * 2; // one full turn in 1 sec at speed=1
      }

      configure(route) {
        this.route = route;
      }

      setPaused(paused) {
        this.paused = paused;
        const pathMotion = this.world.systems.get("PathMotionSystem");
        pathMotion?.setPausedAll(paused);
      }

      setSpeed(speed) {
        this.speed = speed;
        const pathMotion = this.world.systems.get("PathMotionSystem");
        pathMotion?.setSpeedAll(speed);
      }

      getState() {
        const pathMotion = this.world.systems.get("PathMotionSystem");
        return {
          paused: this.paused,
          speed: this.speed,
          boxCount: this.boxIds.length,
          currentlyProcessedId: this.currentlyProcessedId,
          boxes: this.boxIds.map((id) => ({ id, ...(pathMotion?.getStatus(id) || {}) })),
        };
      }

      _spawnBox() {
        const pathMotion = this.world.systems.get("PathMotionSystem");
        if (!pathMotion || !this.route) return;
        const id = `box-${this._nextBoxNum++}`;
        const mesh = MeshBuilder.CreateBox(id, { size: 0.6 }, this.world.ctx.scene);
        mesh.position.x = this.route[0][0];
        mesh.position.y = this.route[0][1] ?? 0.3;
        mesh.position.z = this.route[0][2];
        const mat = new StandardMaterial(`${id}Mat`, this.world.ctx.scene);
        mat.diffuseColor = new Color3(0.75, 0.55, 0.25);
        mesh.material = mat;
        this.world.addEntity(new Entity(id, { mesh }));
        pathMotion.registerRoute(id, this.route, { speed: this.speed, loop: false, startPaused: this.paused });
        this.boxIds.push(id);
        this._lastIndex.set(id, 0);
      }

      update(dtSeconds) {
        const pathMotion = this.world.systems.get("PathMotionSystem");
        if (!pathMotion || !this.route) return;
        this._clock += dtSeconds;

        if (!this.paused) {
          this.spawnTimer += dtSeconds;
          if (this.spawnTimer >= this.spawnIntervalSec) {
            this.spawnTimer = 0;
            this._spawnBox();
          }
        }

        for (const id of [...this.boxIds]) {
          const status = pathMotion.getStatus(id);
          if (!status) continue;
          const prevIndex = this._lastIndex.get(id) ?? 0;
          if (status.waypointIndex > prevIndex && status.waypointIndex === 1) {
            this.currentlyProcessedId = id;
            this._processedUntil = this._clock + this.processingHighlightSec;
            // v2: "processed boxes spin once when they leave the processing
            // station" -- this transition (waypointIndex 0->1) is exactly
            // that departure moment (see this file's header comment on
            // route semantics). One-shot, not the shared library/systems/
            // spin.js's continuous spin -- doesn't warrant promoting a new
            // shared primitive for a single-fire rotation this specific.
            this._spinning.set(id, Math.PI * 2);
          }
          this._lastIndex.set(id, status.waypointIndex);
          if (status.atEnd) {
            pathMotion.unregisterRoute(id);
            this.world.removeEntity(id);
            this.boxIds = this.boxIds.filter((x) => x !== id);
            this._lastIndex.delete(id);
            this._spinning.delete(id);
            if (this.currentlyProcessedId === id) this.currentlyProcessedId = null;
          }
        }
        if (this.currentlyProcessedId && this._clock > this._processedUntil) {
          this.currentlyProcessedId = null;
        }

        for (const [id, remaining] of [...this._spinning]) {
          const entity = this.world.getEntity(id);
          if (!entity?.mesh) { this._spinning.delete(id); continue; }
          const step = Math.min(remaining, this.spinRateRadPerSec * dtSeconds);
          entity.mesh.rotation.y += step;
          const left = remaining - step;
          if (left <= 0) this._spinning.delete(id); else this._spinning.set(id, left);
        }

        // Visual highlight -- direct material tweak, no new system needed
        // for a one-off color swap (AGENT.md rule 3: parameterize existing
        // pieces rather than adding machinery for something this small).
        for (const id of this.boxIds) {
          const entity = this.world.getEntity(id);
          if (!entity?.mesh?.material) continue;
          entity.mesh.material.emissiveColor = id === this.currentlyProcessedId
            ? new Color3(1, 0.85, 0.1)
            : new Color3(0, 0, 0);
        }
      }

      serializeState() {
        return {
          route: this.route,
          spawnIntervalSec: this.spawnIntervalSec,
          spawnTimer: this.spawnTimer,
          speed: this.speed,
          paused: this.paused,
          boxIds: this.boxIds,
          lastIndex: [...this._lastIndex.entries()],
          nextBoxNum: this._nextBoxNum,
          currentlyProcessedId: this.currentlyProcessedId,
          clock: this._clock,
          processedUntil: this._processedUntil,
          spinning: [...this._spinning.entries()],
        };
      }

      restoreState(state) {
        if (!state || !Array.isArray(state.boxIds)) {
          throw new Error("ConveyorSystem.restoreState: incompatible state shape");
        }
        this.route = state.route;
        this.spawnIntervalSec = state.spawnIntervalSec;
        this.spawnTimer = state.spawnTimer;
        this.speed = state.speed;
        this.paused = state.paused;
        this.boxIds = state.boxIds;
        this._lastIndex = new Map(state.lastIndex);
        this._nextBoxNum = state.nextBoxNum;
        this.currentlyProcessedId = state.currentlyProcessedId;
        this._clock = state.clock;
        this._processedUntil = state.processedUntil;
        // Absent on a v1 state (reloading FROM the pre-spin version) --
        // defaults to no in-flight spins rather than throwing, since this
        // one new field being missing doesn't make the rest of the state
        // incompatible.
        this._spinning = new Map(state.spinning || []);
      }
    }
    return new ConveyorSystem();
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
