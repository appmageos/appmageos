// Entrypoint: "generic-model-viewer" -- fixture for item 5's "generic-
// model acceptance" (2026-09-16 "make Experience practical" pass): loads
// arbitrary real GLB assets via ctx.assets.requireModel(), on demand, to
// prove the loader is genuinely generic (works for ANY matching model,
// not hardcoded to HRA/anatomy). Nothing here knows or cares what a
// "rover" or a "lunar module" is -- it just asks for {type:"model",
// tags:[...]} and reports what came back.
const ExperienceSDK = window.AppMageExperienceSDK;

class GenericModelViewerEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    const { MeshBuilder, StandardMaterial, Color3 } = ctx.babylon;
    const world = new ExperienceSDK.World(ctx);
    const { definition: prefabsModule } = await ctx.loadModule("library/prefabs");
    const prefabs = prefabsModule.create(ctx);
    const { definition: cameraModule } = await ctx.loadModule("library/controllers/orbit-camera");
    const cameraController = cameraModule.create(ctx);
    cameraController.attach(ctx, ctx.scene.activeCamera);
    world.installSystem("OrbitCameraController", cameraController);
    const { definition: presetModule } = await ctx.loadModule("library/presets/overlay-scene");
    const overlayScene = presetModule.create(ctx);

    let counter = 0;
    ctx.registerCapability("loadModelByTags", (text) => {
      counter += 1;
      const id = `model-${counter}`;
      const mesh = MeshBuilder.CreateBox(id, { size: 0.5 }, ctx.scene);
      const mat = new StandardMaterial(`${id}Mat`, ctx.scene);
      mat.diffuseColor = new Color3(0.5, 0.5, 0.5);
      mesh.material = mat;
      const entity = world.addEntity(new ExperienceSDK.Entity(id, { mesh }));
      ctx.assets.requireModel(id, { type: "model", text }, entity, { targetSize: 2, timeoutMs: 20000, modelTimeoutMs: 20000 });
      return { logicalId: id };
    });

    ctx.registerCapability("getModelStatus", (logicalId) => ctx.assets.get(logicalId));

    ctx.registerCapability("frameLastModel", (logicalId) => {
      const entity = world.getEntity(logicalId);
      if (!entity) return { ok: false, reason: "entity_not_found" };
      return cameraController.frameEntity(entity, { paddingFactor: 2 });
    });

    overlayScene.apply(world, { cameraController, paddingFactor: 2 });
    return world;
  }
}

window.__appmageEntryPointClass = GenericModelViewerEntryPoint;
