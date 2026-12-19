// Racing environment (Phase 4) -- architecture proof, not a polished game.
// Composed almost entirely from the shared library: LightRig +
// EnvironmentGround + Vehicle + Checkpoint prefabs, VehicleController +
// CheckpointSystem + LapSystem + RespawnSystem + ChaseCameraController.
// The only bespoke code below is the track layout (4 checkpoints forming a
// loop) and wiring six Runtime Bridge capabilities.
const ExperienceSDK = window.AppMageExperienceSDK;

// A simple 4-point rectangular loop -- "keep track geometry simple" per
// the brief. heading is the direction a vehicle facing that checkpoint
// from the previous one would be traveling (used by respawn-at-checkpoint).
const TRACK = [
  { id: "cp0", position: [0, 0, 8], heading: 0 },
  { id: "cp1", position: [8, 0, 0], heading: Math.PI / 2 },
  { id: "cp2", position: [0, 0, -8], heading: Math.PI },
  { id: "cp3", position: [-8, 0, 0], heading: -Math.PI / 2 },
];
const START_POSITION = [0, 0.2, 0];
const START_HEADING = 0;
const CHECKPOINT_RADIUS = 2.5;

class RacingEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    ctx.scheduler.setMode("animated"); // continuous driving needs continuous frames, same reasoning as water-cycle.js

    const [prefabsModule, vehicleModule, checkpointModule, lapModule, respawnModule, chaseCameraModule] = await Promise.all([
      ctx.loadModule("library/prefabs"),
      ctx.loadModule("library/controllers/vehicle"),
      ctx.loadModule("library/systems/checkpoint"),
      ctx.loadModule("library/systems/lap"),
      ctx.loadModule("library/systems/respawn"),
      ctx.loadModule("library/controllers/chase-camera"),
    ]);
    const prefabs = prefabsModule.definition.create(ctx);
    const world = new ExperienceSDK.World(ctx);

    prefabs.LightRig.instantiate(ctx, { ambientIntensity: 0.6, keyIntensity: 0.7, keyPosition: [0, 8, 0] });
    world.addEntity(prefabs.EnvironmentGround.instantiate(ctx, { id: "track-ground", size: 24, color: [0.2, 0.35, 0.22] }));

    for (const cp of TRACK) {
      world.addEntity(prefabs.Checkpoint.instantiate(ctx, { id: cp.id, radius: CHECKPOINT_RADIUS, position: cp.position }));
    }

    const car = prefabs.Vehicle.instantiate(ctx, { id: "car", position: START_POSITION });
    world.addEntity(car);

    // VehicleController first -- everything else this frame reads the
    // vehicle's post-movement position.
    const vehicle = vehicleModule.definition.create(ctx, { maxSpeed: 9, acceleration: 7, brakingForce: 14, friction: 2.5, turnRate: 2.4 });
    vehicle.attach(ctx, car);
    world.installSystem("VehicleController", vehicle);

    const checkpoints = checkpointModule.definition.create(ctx);
    checkpoints.defineCourse("player", "car", TRACK.map((cp) => ({ id: cp.id, position: cp.position, radius: CHECKPOINT_RADIUS, heading: cp.heading })));
    world.installSystem("CheckpointSystem", checkpoints);
    ctx.registerReloadableSystem("library/systems/checkpoint", "CheckpointSystem");

    const laps = lapModule.definition.create(ctx);
    laps.registerRacer("player", { totalLaps: 3 });
    world.installSystem("LapSystem", laps);
    ctx.registerReloadableSystem("library/systems/lap", "LapSystem");

    const respawn = respawnModule.definition.create(ctx);
    respawn.registerSpawnPoint("start", START_POSITION, START_HEADING);
    respawn.registerRacer("player", { entityId: "car", controllerName: "VehicleController", defaultSpawnPointId: "start" });
    world.installSystem("RespawnSystem", respawn);

    const chaseCamera = chaseCameraModule.definition.create(ctx);
    chaseCamera.attach(ctx, ctx.scene.activeCamera);
    chaseCamera.track(car, { distance: 6, height: 2.5, smoothing: 0.12 });
    world.installSystem("ChaseCameraController", chaseCamera);
    ctx.scene.activeCamera.detachControl?.(); // chase camera owns positioning now; don't fight manual orbit-drag

    // Every capability below looks up its system FRESH via
    // world.systems.get(name) rather than closing over the vehicle/
    // checkpoints/laps/respawn locals above -- confirmed live: a
    // capability that captures a reloadable system's instance directly
    // keeps operating on the disposed pre-reload instance forever after
    // runtime.reloadModule swaps it out (the library's own systems already
    // follow this discipline when referencing each other; the entrypoint's
    // own capabilities need to as well, for exactly the same reason).
    // Audio cue (2026-09-16 UX pass, item 4/E): a short chime on each
    // checkpoint completion -- "audio cues where appropriate," never
    // autoplaying, only ever in response to a real gameplay event. Polls
    // CheckpointSystem's own drainCompletions() once per frame via a
    // minimal inline System -- exactly the same "look the system up fresh
    // by name" discipline every other capability above already follows.
    world.installSystem("AudioCueSystem", {
      world: null,
      update() {
        const completions = world.systems.get("CheckpointSystem")?.drainCompletions?.() || [];
        for (const _ of completions) ctx.audio.play("checkpoint-chime", { url: "assets/sounds/chime.wav", volume: 0.5 });
      },
    });

    ctx.registerCapability("setThrottle", (value) => { const v = world.systems.get("VehicleController"); v.setThrottle(Number(value)); return v.getState(); });
    ctx.registerCapability("setSteering", (value) => { const v = world.systems.get("VehicleController"); v.setSteering(Number(value)); return v.getState(); });
    ctx.registerCapability("setBrake", (value) => { const v = world.systems.get("VehicleController"); v.setBrake(Number(value)); return v.getState(); });
    ctx.registerCapability("respawn", (mode = "lastCheckpoint", delaySec = 0) => world.systems.get("RespawnSystem").respawn("player", { mode, delaySec }));
    ctx.registerCapability("getVehicleState", () => world.systems.get("VehicleController").getState());
    ctx.registerCapability("getRaceState", () => ({
      vehicle: world.systems.get("VehicleController").getState(),
      checkpoint: world.systems.get("CheckpointSystem").getStatus("player"),
      lap: world.systems.get("LapSystem").getStatus("player"),
    }));

    // Keyboard play (WASD / arrow keys, Space = brake). Only effective while the surface has keyboard
    // focus, i.e. input mode "exclusive" (or a normal window). simulateKey lets tests and agents drive
    // the exact same handlers without native input injection.
    const held = new Set();
    const apply = () => {
      const v = world.systems.get("VehicleController");
      const down = (...k) => k.some((x) => held.has(x));
      v.setThrottle(down("w", "arrowup") ? 1 : 0);
      v.setBrake(down(" ", "s", "arrowdown") ? 1 : 0);
      v.setSteering((down("d", "arrowright") ? 1 : 0) - (down("a", "arrowleft") ? 1 : 0));
    };
    const onKey = (isDown) => (event) => {
      const key = String(event.key || "").toLowerCase();
      if (!["w", "a", "s", "d", " ", "arrowup", "arrowdown", "arrowleft", "arrowright"].includes(key)) return;
      if (event.preventDefault) event.preventDefault();
      if (isDown) held.add(key); else held.delete(key);
      apply();
    };
    this._keyHandlers = { down: onKey(true), up: onKey(false) };
    window.addEventListener("keydown", this._keyHandlers.down);
    window.addEventListener("keyup", this._keyHandlers.up);
    ctx.registerCapability("simulateKey", (key, isDown = true) => {
      window.dispatchEvent(new KeyboardEvent(isDown ? "keydown" : "keyup", { key: String(key), cancelable: true }));
      return world.systems.get("VehicleController").getState();
    });

    return world;
  }

  async unmount() {
    if (this._keyHandlers) {
      window.removeEventListener("keydown", this._keyHandlers.down);
      window.removeEventListener("keyup", this._keyHandlers.up);
      this._keyHandlers = null;
    }
  }
}

window.__appmageEntryPointClass = RacingEntryPoint;
