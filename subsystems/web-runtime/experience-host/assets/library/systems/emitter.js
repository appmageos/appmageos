// Reusable library System: "library/systems/emitter" (Phase 4 --
// promoted from the water-cycle arbitrary-composition test, where both
// "evaporation" (rising vapor) and "precipitation" (falling rain) turned
// out to be the SAME primitive with opposite velocity -- a minimal
// particle-ish emitter, not a real Babylon ParticleSystem (no GPU particle
// module in the tree-shaken bundle, and this covers the common "small
// objects drifting/falling/rising along a vector, recycled forever" case
// without pulling one in).
//
// PURPOSE: spawns small primitive meshes at a configurable rate, moves
// each one along `velocity` for `lifetimeSec`, then recycles it back to
// the spawn point (endless loop, not a one-shot burst).
//
// OPTIONS (per emitter, via createEmitter): {
//   origin: [x,y,z], velocity: [x,y,z] (units/sec), lifetimeSec: number,
//   rate: number (particles/sec), maxParticles: number,
//   size?: number (default 0.06), color?: [r,g,b] (default light blue),
//   jitter?: number (default 0 -- random XZ offset added to each spawn),
// }
//
// LIFECYCLE: createEmitter(ctx, id, opts) -> emitterId; setActive(emitterId,
// bool) pauses/resumes spawning without destroying existing particles;
// removeEmitter(emitterId) disposes every mesh it owns.
//
// STATE: serializeState() intentionally does NOT capture individual
// particle positions (they're a continuous simulation, not meaningful to
// resume mid-flight) -- it captures each emitter's CONFIG (origin,
// velocity, lifetime, rate, active) so a reload resumes the same emitters
// from a fresh, empty state rather than losing them entirely. This is a
// deliberate, documented simplification of the module ABI's "state where
// meaningful" clause, not an oversight.
AppMageExperience.defineModule({
  id: "library/systems/emitter",

  create(ctx) {
    const { MeshBuilder, StandardMaterial, Color3 } = ctx.babylon;

    class EmitterSystem extends AppMageExperienceSDK.System {
      constructor() {
        super();
        this.emitters = new Map(); // emitterId -> { opts, active, spawnAccumulator, particles: [{mesh, age}] }
        this._nextParticleId = 1;
      }

      createEmitter(id, opts) {
        this.emitters.set(id, { opts: { size: 0.06, color: [0.6, 0.8, 1], jitter: 0, maxParticles: 20, ...opts }, active: true, spawnAccumulator: 0, particles: [] });
        return id;
      }

      setActive(id, active) {
        const emitter = this.emitters.get(id);
        if (emitter) emitter.active = active;
      }

      removeEmitter(id) {
        const emitter = this.emitters.get(id);
        if (!emitter) return;
        for (const p of emitter.particles) p.mesh.dispose();
        this.emitters.delete(id);
      }

      update(dtSeconds) {
        const simSpeed = this.world?.ctx?.state.get("simSpeed") ?? 1;
        const dt = dtSeconds * simSpeed;
        for (const [emitterId, emitter] of this.emitters) {
          const { opts } = emitter;
          if (emitter.active && emitter.particles.length < opts.maxParticles) {
            emitter.spawnAccumulator += dt * opts.rate;
            while (emitter.spawnAccumulator >= 1 && emitter.particles.length < opts.maxParticles) {
              emitter.spawnAccumulator -= 1;
              emitter.particles.push(this._spawnParticle(emitterId, opts));
            }
          }
          for (let i = emitter.particles.length - 1; i >= 0; i--) {
            const p = emitter.particles[i];
            p.age += dt;
            if (p.age >= opts.lifetimeSec) {
              p.mesh.dispose();
              emitter.particles.splice(i, 1);
              continue;
            }
            p.mesh.position.x += opts.velocity[0] * dt;
            p.mesh.position.y += opts.velocity[1] * dt;
            p.mesh.position.z += opts.velocity[2] * dt;
          }
        }
      }

      _spawnParticle(emitterId, opts) {
        const jitter = opts.jitter || 0;
        const mesh = MeshBuilder.CreateSphere(`emitter-${emitterId}-p${this._nextParticleId++}`, { diameter: opts.size }, ctx.scene);
        mesh.position.x = opts.origin[0] + (jitter ? (Math.random() - 0.5) * jitter : 0);
        mesh.position.y = opts.origin[1];
        mesh.position.z = opts.origin[2] + (jitter ? (Math.random() - 0.5) * jitter : 0);
        const mat = new StandardMaterial(`${mesh.name}Mat`, ctx.scene);
        mat.diffuseColor = new Color3(...opts.color);
        mat.emissiveColor = new Color3(...opts.color.map((c) => c * 0.3));
        mesh.material = mat;
        return { mesh, age: 0 };
      }

      serializeState() {
        return { emitters: [...this.emitters.entries()].map(([id, e]) => [id, { opts: e.opts, active: e.active }]) };
      }

      restoreState(state) {
        if (!state || !Array.isArray(state.emitters)) {
          throw new Error("EmitterSystem.restoreState: incompatible state shape");
        }
        for (const [id, { opts, active }] of state.emitters) {
          this.createEmitter(id, opts);
          this.emitters.get(id).active = active;
        }
      }

      dispose() {
        for (const id of [...this.emitters.keys()]) this.removeEmitter(id);
      }
    }
    return new EmitterSystem();
  },

  dispose(instance) { instance.dispose(); },
  serializeState(instance) { return instance.serializeState(); },
  restoreState(instance, state) { instance.restoreState(state); },
});
