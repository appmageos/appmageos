// Entrypoint: "asset-smoke" -- a minimal, disposable fixture used ONLY to
// verify the real Asset Engine search->resolve->download->attach chain
// end-to-end with a query never touched during this session's debugging
// (a wooden barrel, real PolyHaven model), proving the fix generalizes
// rather than only working for cases already iterated on directly.
const ExperienceSDK = window.AppMageExperienceSDK;

class AssetSmokeEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    const { MeshBuilder, StandardMaterial, Color3, Vector3 } = ctx.babylon;
    const world = new ExperienceSDK.World(ctx);

    const { definition: cameraModule } = await ctx.loadModule("library/controllers/orbit-camera");
    const cameraController = cameraModule.create(ctx);
    cameraController.attach(ctx, ctx.scene.activeCamera);
    world.installSystem("OrbitCameraController", cameraController);

    const placeholderMat = new StandardMaterial("placeholderMat", ctx.scene);
    placeholderMat.diffuseColor = new Color3(0.5, 0.5, 0.5);
    const placeholderMesh = MeshBuilder.CreateBox("item", { size: 0.5 }, ctx.scene);
    placeholderMesh.position = new Vector3(0, 0.5, 0);
    placeholderMesh.material = placeholderMat;
    const itemEntity = world.addEntity(new ExperienceSDK.Entity("item", { mesh: placeholderMesh }));

    ctx.assets.requireModel("item", { type: "model", text: "wooden barrel" }, itemEntity, { targetSize: 1.0 });
    ctx.events.addEventListener("assetStatusChanged", (e) => {
      if (e.detail.logicalId !== "item") return;
      if (e.detail.status === "ready") cameraController.frameEntity(itemEntity, { paddingFactor: 1.8, durationSec: 0.5 });
    });
    ctx.registerCapability("getItemStatus", () => ctx.assets.get("item"));

    const { definition: presetModule } = await ctx.loadModule("library/presets/overlay-scene");
    const overlayScene = presetModule.create(ctx);
    overlayScene.apply(world, { cameraController, paddingFactor: 1.8 });

    ctx.scheduler.setMode("animated");
    return world;
  }
}

window.__appmageEntryPointClass = AssetSmokeEntryPoint;
