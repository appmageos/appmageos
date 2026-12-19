// Reusable library Controller: "library/controllers/vehicle" (Phase 4 --
// Racing).
//
// PURPOSE: deterministic arcade-style ground-vehicle driving -- forward/
// reverse acceleration, braking, steering, simple friction/drag. Suitable
// for racing, demos, simulations, and (the reason this matters) AI/
// autonomous vehicle experiments -- NOT a high-fidelity physics sim.
//
// INPUT ARCHITECTURE (item 3 -- important for future callers): this
// controller has NO keyboard/gamepad/input-device code anywhere in it. It
// only exposes a small structured intent surface --
// setThrottle/setSteering/setBrake/reset() -- and integrates physics from
// whatever those were last set to. A keyboard handler, a gamepad poll loop,
// an AI agent's runtime.invoke calls, a scripted opponent, and a remote
// user are all just "something that calls setThrottle/setSteering" --
// this controller cannot tell them apart and never needs to.
//
// OPTIONS (at construction, via create(ctx, params)): {
//   maxSpeed?: number (default 8),        reverseMaxSpeed?: number (default 3),
//   acceleration?: number (default 6),    brakingForce?: number (default 12),
//   friction?: number (default 2),        turnRate?: number (rad/s at full steering+speed, default 2.2),
// }
//
// LIFECYCLE: attach(ctx, entity) before first use (entity needs a .mesh);
// update(dtSeconds) integrates physics and moves entity.mesh -- install
// into world.systems (world.installSystem) so it ticks automatically, same
// pattern as orbit-camera/chase-camera.
//
// STATE: serializeState()/restoreState() round-trip speed/steering/
// throttle/brake/heading -- NOT entity.mesh.position, which lives on the
// Entity (unaffected by reloading this controller) and is deliberately
// left alone so a mid-race hot reload never teleports the vehicle.
AppMageExperience.defineModule({
  id: "library/controllers/vehicle",

  create(ctx, params = {}) {
    class VehicleController extends AppMageExperienceSDK.Controller {
      constructor() {
        super();
        this.maxSpeed = params.maxSpeed ?? 8;
        this.reverseMaxSpeed = params.reverseMaxSpeed ?? 3;
        this.acceleration = params.acceleration ?? 6;
        this.brakingForce = params.brakingForce ?? 12;
        this.friction = params.friction ?? 2;
        this.turnRate = params.turnRate ?? 2.2;

        this.throttle = 0; // -1..1 (negative = reverse intent)
        this.steering = 0; // -1..1
        this.brake = 0;    // 0..1
        this.speed = 0;    // signed, current units/sec
        this.heading = 0;  // radians, world Y rotation
      }

      // ---- input-intent surface (item 3) -- the ONLY way to drive this vehicle ----
      setThrottle(value) { this.throttle = Math.max(-1, Math.min(1, value)); }
      setSteering(value) { this.steering = Math.max(-1, Math.min(1, value)); }
      setBrake(value) { this.brake = Math.max(0, Math.min(1, value)); }

      /** Repositions the vehicle and zeroes its dynamics -- used directly, or by library/systems/respawn. */
      reset(position, headingRad = 0) {
        if (position && this.target?.mesh) {
          this.target.mesh.position.x = position[0];
          this.target.mesh.position.y = position[1] ?? this.target.mesh.position.y;
          this.target.mesh.position.z = position[2];
        }
        this.heading = headingRad;
        if (this.target?.mesh) this.target.mesh.rotation.y = headingRad;
        this.speed = 0;
        this.throttle = 0;
        this.steering = 0;
        this.brake = 0;
      }

      update(dtSeconds) {
        const mesh = this.target?.mesh;
        if (!mesh) return;

        // Longitudinal dynamics: throttle accelerates (forward or reverse
        // depending on sign), brake decelerates toward zero regardless of
        // direction, friction always pulls speed toward zero when coasting.
        if (this.brake > 0) {
          const decel = this.brakingForce * this.brake * dtSeconds;
          this.speed = this.speed > 0 ? Math.max(0, this.speed - decel) : Math.min(0, this.speed + decel);
        } else if (this.throttle !== 0) {
          const cap = this.throttle > 0 ? this.maxSpeed : this.reverseMaxSpeed;
          this.speed += this.acceleration * this.throttle * dtSeconds;
          this.speed = Math.max(-this.reverseMaxSpeed, Math.min(this.maxSpeed, this.speed));
          void cap; // cap already enforced by the clamp above; kept named for clarity
        } else {
          const decel = this.friction * dtSeconds;
          this.speed = this.speed > 0 ? Math.max(0, this.speed - decel) : Math.min(0, this.speed + decel);
        }

        // Steering: turn rate scales with speed fraction (no steering
        // while stationary -- an arcade convention, not physically exact)
        // and reverses sense in reverse gear, matching real-vehicle intuition.
        const speedFraction = Math.max(-1, Math.min(1, this.speed / this.maxSpeed));
        this.heading += this.steering * this.turnRate * speedFraction * dtSeconds;
        mesh.rotation.y = this.heading;

        mesh.position.x += Math.sin(this.heading) * this.speed * dtSeconds;
        mesh.position.z += Math.cos(this.heading) * this.speed * dtSeconds;
      }

      getState() {
        return {
          speed: this.speed,
          position: this.target?.mesh ? [this.target.mesh.position.x, this.target.mesh.position.y, this.target.mesh.position.z] : null,
          rotation: this.heading,
          steering: this.steering,
          throttle: this.throttle,
          brake: this.brake,
        };
      }

      serializeState() {
        // Includes the tuning params too, not just dynamics -- the generic
        // runtime.reloadModule lifecycle only ever calls create(ctx) (one
        // arg) on reload, so a reloaded instance would otherwise silently
        // fall back to this file's defaults and lose whatever construction
        // params the entrypoint originally passed. Carrying them through
        // state is what makes "compatible race state restored" actually
        // mean the SAME tuned vehicle, not a freshly-defaulted one.
        return {
          speed: this.speed, heading: this.heading, throttle: this.throttle, steering: this.steering, brake: this.brake,
          maxSpeed: this.maxSpeed, reverseMaxSpeed: this.reverseMaxSpeed, acceleration: this.acceleration, brakingForce: this.brakingForce, friction: this.friction, turnRate: this.turnRate,
        };
      }

      restoreState(state) {
        if (!state || typeof state.speed !== "number") {
          throw new Error("VehicleController.restoreState: incompatible state shape");
        }
        this.speed = state.speed;
        this.heading = state.heading;
        this.throttle = state.throttle;
        this.steering = state.steering;
        this.brake = state.brake;
        if (typeof state.maxSpeed === "number") {
          this.maxSpeed = state.maxSpeed;
          this.reverseMaxSpeed = state.reverseMaxSpeed;
          this.acceleration = state.acceleration;
          this.brakingForce = state.brakingForce;
          this.friction = state.friction;
          this.turnRate = state.turnRate;
        }
      }
    }
    return new VehicleController();
  },

  dispose(instance) { instance.detach(); },
  serializeState(instance) { return instance.serializeState(); },
  restoreState(instance, state) { instance.restoreState(state); },
});
