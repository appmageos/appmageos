// Entrypoint: "factory-conveyor" -- interactive 3D factory conveyor line
// (input station -> processing station -> output area), built entirely
// from existing shared library prefabs (EnvironmentGround, LightRig,
// PrimitiveObject, Label -- none duplicated) plus one new genuinely
// reusable shared System (library/systems/path-motion, added for this)
// and one project-specific reloadable System (systems/conveyor) that
// composes it. No project-specific behavior was added to native code, the
// Runtime Bridge, the Asset Engine, or the runtime host -- this is
// ordinary project/library code.
const ExperienceSDK = window.AppMageExperienceSDK;

class FactoryConveyorEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    const { PointLight, Vector3 } = ctx.babylon;
    const world = new ExperienceSDK.World(ctx);

    const { definition: prefabsModule } = await ctx.loadModule("library/prefabs");
    const prefabs = prefabsModule.create(ctx);

    const ground = prefabs.EnvironmentGround.instantiate(ctx, { id: "ground", size: 24, color: [0.32, 0.32, 0.35] });
    world.addEntity(ground);
    prefabs.LightRig.instantiate(ctx, { keyPosition: [0, 6, -3] });
    new PointLight("conveyorFill", new Vector3(0, 4, 3), ctx.scene).intensity = 0.3;

    const inputPos = [-6, 0.3, 0];
    const processingPos = [0, 0.3, 0];
    const outputPos = [6, 0.3, 0];

    world.addEntity(prefabs.PrimitiveObject.instantiate(ctx, { id: "station-input", shape: "cylinder", size: 1.4, color: [0.2, 0.6, 0.3], position: [inputPos[0], 0, inputPos[2]] }));
    world.addEntity(prefabs.PrimitiveObject.instantiate(ctx, { id: "station-processing", shape: "cylinder", size: 1.4, color: [0.7, 0.5, 0.1], position: [processingPos[0], 0, processingPos[2]] }));
    world.addEntity(prefabs.PrimitiveObject.instantiate(ctx, { id: "station-output", shape: "cylinder", size: 1.4, color: [0.2, 0.4, 0.7], position: [outputPos[0], 0, outputPos[2]] }));

    world.addEntity(prefabs.Label.instantiate(ctx, { id: "label-input", text: "Input", position: [inputPos[0], 1.6, inputPos[2]] }));
    world.addEntity(prefabs.Label.instantiate(ctx, { id: "label-processing", text: "Processing", position: [processingPos[0], 1.6, processingPos[2]] }));
    world.addEntity(prefabs.Label.instantiate(ctx, { id: "label-output", text: "Output", position: [outputPos[0], 1.6, outputPos[2]] }));

    const { definition: pathMotionModule } = await ctx.loadModule("library/systems/path-motion");
    const pathMotion = pathMotionModule.create(ctx);
    world.installSystem("PathMotionSystem", pathMotion);
    pathMotion.initialize();
    pathMotion.start();
    ctx.registerReloadableSystem("library/systems/path-motion", "PathMotionSystem");

    const { definition: conveyorModule } = await ctx.loadModule("systems/conveyor");
    const conveyor = conveyorModule.create(ctx);
    world.installSystem("ConveyorSystem", conveyor);
    conveyor.initialize();
    conveyor.start();
    conveyor.configure([inputPos, processingPos, outputPos]);
    ctx.registerReloadableSystem("systems/conveyor", "ConveyorSystem");

    // Fresh world.systems.get() lookups every call (never a stored local
    // reference) -- same pattern racing.js's capabilities use -- so these
    // stay correct across a runtime.reloadModule of either system.
    // Audio cue (2026-09-16 UX pass, item 4/C): a quiet looping hum while
    // the conveyor is actually running -- "sound if appropriate" for a
    // control-heavy Experience, silenced automatically when paused, never
    // playing at mount before the caller has done anything.
    let conveyorHumOn = false;
    const syncConveyorAudio = (running) => {
      if (running === conveyorHumOn) return;
      conveyorHumOn = running;
      if (running) ctx.audio.play("conveyor-hum", { url: "assets/sounds/hum.wav", volume: 0.2, loop: true });
      else ctx.audio.stop("conveyor-hum");
    };

    ctx.registerCapability("setConveyorPaused", (paused) => {
      world.systems.get("ConveyorSystem").setPaused(Boolean(paused));
      syncConveyorAudio(!paused);
      return world.systems.get("ConveyorSystem").getState();
    });
    ctx.registerCapability("setConveyorSpeed", (speed) => { world.systems.get("ConveyorSystem").setSpeed(Number(speed)); return world.systems.get("ConveyorSystem").getState(); });
    ctx.registerCapability("getConveyorState", () => world.systems.get("ConveyorSystem").getState());

    // Asset Engine hot-swap (same round trip default-project/outdoor-scene.js's
    // Tree/Planet prefabs already prove): declares a requirement, keeps
    // rendering the flat-color placeholder immediately, and swaps the real
    // texture in when the OS Asset Engine resolves it -- entirely within
    // this same running session, no restart.
    ctx.registerCapability("useIndustrialFloor", () => {
      const { Texture, Color3 } = ctx.babylon;
      const existing = ctx.assets.get("factory-floor");
      if (existing) return { ok: true, status: existing.status, alreadyRequested: true };
      ctx.assets.require("factory-floor", { type: "texture", tags: ["industrial", "concrete", "floor"] }, {
        onReady: ({ localPath, metadata }) => {
          const texture = new Texture(`file://${localPath}`, ctx.scene);
          ground.mesh.material.diffuseTexture = texture;
          ground.mesh.material.diffuseColor = new Color3(1, 1, 1);
          ctx.state.set("floorAssetId", metadata?.id || null);
        },
      });
      return { ok: true, status: "requested" };
    });
    ctx.registerCapability("getFloorAssetStatus", () => {
      const req = ctx.assets.get("factory-floor");
      return req ? { status: req.status, resolvedRef: req.resolvedRef } : { status: "not_requested" };
    });

    // Exposes ctx.surface.setMode() through the same runtime.invoke path
    // every other capability here uses -- a caller drives surface mode
    // through the stable Runtime Bridge, never a debug-only channel.
    ctx.registerCapability("setSurfaceMode", (mode) => ({ ok: ctx.surface.setMode(mode), mode: ctx.surface.getMode() }));

    ctx.scheduler.setMode("animated");
    return world;
  }
}

window.__appmageEntryPointClass = FactoryConveyorEntryPoint;
