// Default Experience Project -- object-viewer entrypoint (2026-09-16 UX/
// behavior completion pass, test matrix item B: "Single realistic/
// object-centric model. Expected: overlay, excellent framing/readability
// against arbitrary desktop background."). A single composed object (a
// faceted "gem" on a stand, built from primitives -- no glTF loader
// exists yet, see experience-ux-completion-2026-09.md item 8) with the
// overlay preset's lighting/framing doing the actual work being tested
// here, plus a slow idle spin (library/systems/spin) so it never reads as
// a static debug scene.
const ExperienceSDK = window.AppMageExperienceSDK;

class ObjectViewerEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    const { MeshBuilder, StandardMaterial, Color3, Vector3 } = ctx.babylon;
    const world = new ExperienceSDK.World(ctx);

    const [presetModule, cameraModule, spinModule, interactionModule] = await Promise.all([
      ctx.loadModule("library/presets/overlay-scene"),
      ctx.loadModule("library/controllers/orbit-camera"),
      ctx.loadModule("library/systems/spin"),
      ctx.loadModule("library/interaction"),
    ]);
    const cameraController = cameraModule.definition.create(ctx);
    cameraController.attach(ctx, ctx.scene.activeCamera);
    world.installSystem("OrbitCameraController", cameraController);
    const spinSystem = spinModule.definition.create(ctx);
    world.installSystem("SpinSystem", spinSystem);
    spinSystem.initialize();
    spinSystem.start();
    ctx.registerReloadableSystem("library/systems/spin", "SpinSystem");
    const interaction = interactionModule.definition.create(ctx);

    const gem = MeshBuilder.CreatePolyhedron("gem", { type: 3, size: 0.9 }, ctx.scene); // type 3 = icosahedron -- a genuinely faceted, "realistic gem"-reading silhouette from ONLY bundled primitives
    gem.position = new Vector3(0, 0.6, 0);
    const gemMat = new StandardMaterial("gemMat", ctx.scene);
    gemMat.diffuseColor = new Color3(0.25, 0.55, 0.85);
    gemMat.specularColor = new Color3(1, 1, 1);
    gemMat.specularPower = 128; // sharp, glassy highlight -- this is exactly the kind of detail that only reads correctly with real lighting, i.e. the thing this test is actually checking
    gem.material = gemMat;
    const gemEntity = world.addEntity(new ExperienceSDK.Entity("gem", { mesh: gem }));
    spinSystem.registerSpin("gem", { axis: "y", speed: 0.4 });

    const stand = MeshBuilder.CreateCylinder("stand", { height: 0.25, diameterTop: 0.5, diameterBottom: 0.7 }, ctx.scene);
    stand.position = new Vector3(0, -0.05, 0);
    const standMat = new StandardMaterial("standMat", ctx.scene);
    standMat.diffuseColor = new Color3(0.15, 0.12, 0.1);
    stand.material = standMat;
    world.addEntity(new ExperienceSDK.Entity("stand", { mesh: stand }));

    interaction.makeSelectable(gemEntity, {
      onSelect: () => cameraController.frameEntity(gemEntity, { paddingFactor: 1.4, durationSec: 0.5 }),
      highlightColor: [1, 1, 0.6],
    });

    const overlayScene = presetModule.definition.create(ctx);
    overlayScene.apply(world, { cameraController, paddingFactor: 2 });

    return world;
  }
}

window.__appmageEntryPointClass = ObjectViewerEntryPoint;
