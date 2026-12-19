// Water cycle visualization -- arbitrary-composition test (Phase 4).
// Genuinely unplanned request: "interactive 3D visualization of the water
// cycle showing evaporation, cloud formation, precipitation, collection,
// labels, and useful camera transitions."
//
// Reused from the shared library (nothing new for these):
//   - library/prefabs: LightRig, PrimitiveObject, EnvironmentGround, Label
//   - library/controllers/presentation: 4-stage sequencing
//   - library/controllers/orbit-camera: camera transitions between stages
//
// New this project needed (both promoted into the library, not left as
// one-off project code -- see library/systems/emitter.js and the Label
// prefab added to library/prefabs.js): a minimal particle-ish emitter
// (rising vapor / falling rain turned out to be the SAME primitive) and
// real text labels (nothing in the library could show text before this).
//
// Everything below this point IS the genuinely bespoke project code:
// which entities exist, where they're placed, and what each of the 4
// stages does with them.
const ExperienceSDK = window.AppMageExperienceSDK;

const STAGES = [
  { title: "1. Evaporation", description: "The sun heats the ocean; water rises as vapor.", focus: "sun", emitter: "vapor" },
  { title: "2. Cloud Formation", description: "Vapor cools and condenses into clouds.", focus: "cloud", emitter: null },
  { title: "3. Precipitation", description: "Saturated clouds release rain back to the ground.", focus: "cloud", emitter: "rain" },
  { title: "4. Collection", description: "Rain collects back into the ocean, and the cycle repeats.", focus: "ocean", emitter: null },
];

class WaterCycleEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    const [prefabsModule, cameraModule, presentationModule, emitterModule] = await Promise.all([
      ctx.loadModule("library/prefabs"),
      ctx.loadModule("library/controllers/orbit-camera"),
      ctx.loadModule("library/controllers/presentation"),
      ctx.loadModule("library/systems/emitter"),
    ]);
    const prefabs = prefabsModule.definition.create(ctx);
    const world = new ExperienceSDK.World(ctx);

    // The emitter's particles need continuous frames to visibly move --
    // the default STATIC scheduler mode (0% idle CPU, one frame per
    // invalidate()) is correct for most Experiences but wrong for this
    // one specifically, so this project opts into continuous rendering
    // itself rather than that becoming the library's default.
    ctx.scheduler.setMode("animated");

    prefabs.LightRig.instantiate(ctx, { ambientIntensity: 0.55, keyIntensity: 0.6, keyPosition: [0, 6, 0] });

    const ground = prefabs.EnvironmentGround.instantiate(ctx, { id: "land", size: 14, color: [0.35, 0.3, 0.2] });
    world.addEntity(ground);

    const ocean = prefabs.PrimitiveObject.instantiate(ctx, { id: "ocean", shape: "box", size: 5, color: [0.1, 0.35, 0.55], position: [-3, -0.4, 0] });
    ocean.mesh.scaling.y = 0.05;
    world.addEntity(ocean);

    const sun = prefabs.PrimitiveObject.instantiate(ctx, { id: "sun", shape: "sphere", size: 1.2, color: [1, 0.85, 0.3], position: [-3, 5, -2] });
    world.addEntity(sun);

    const cloud = prefabs.PrimitiveObject.instantiate(ctx, { id: "cloud", shape: "sphere", size: 1.6, color: [0.85, 0.85, 0.9], position: [-3, 3, 0] });
    world.addEntity(cloud);

    const label = prefabs.Label.instantiate(ctx, { id: "stageLabel", text: STAGES[0].title, width: 3, height: 0.7, position: [-3, 6.5, 0] });
    world.addEntity(label);

    const emitterSystem = emitterModule.definition.create(ctx);
    world.installSystem("EmitterSystem", emitterSystem);
    ctx.registerReloadableSystem("library/systems/emitter", "EmitterSystem");
    emitterSystem.createEmitter("vapor", { origin: [-3, -0.3, 0], velocity: [0, 1.2, 0], lifetimeSec: 2.5, rate: 6, maxParticles: 15, jitter: 2, color: [0.85, 0.9, 1] });
    emitterSystem.createEmitter("rain", { origin: [-3, 2.5, 0], velocity: [0, -2.5, 0], lifetimeSec: 1.2, rate: 10, maxParticles: 20, jitter: 1.5, color: [0.4, 0.6, 0.9] });
    emitterSystem.setActive("vapor", false);
    emitterSystem.setActive("rain", false);

    const orbitCamera = cameraModule.definition.create(ctx);
    orbitCamera.attach(ctx, ctx.scene.activeCamera);
    world.installSystem("OrbitCameraController", orbitCamera);

    const entitiesByFocus = { sun, cloud, ocean };
    const presentation = presentationModule.definition.create(ctx, STAGES);
    presentation.onSlideChange = (stage) => {
      emitterSystem.setActive("vapor", stage.emitter === "vapor");
      emitterSystem.setActive("rain", stage.emitter === "rain");
      label.setText(`${stage.title}\n${stage.description}`);
      orbitCamera.focus(entitiesByFocus[stage.focus], 5, 0.8);
      ctx.scheduler.invalidate();
    };
    presentation.goto(0);

    ctx.registerCapability("stageNext", () => presentation.next());
    ctx.registerCapability("stagePrev", () => presentation.prev());
    ctx.registerCapability("stageGoto", (index) => presentation.goto(index));
    ctx.registerCapability("getStage", () => ({ index: presentation.index, stage: presentation.current }));

    return world;
  }
}

window.__appmageEntryPointClass = WaterCycleEntryPoint;
