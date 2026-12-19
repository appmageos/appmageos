// Presentation environment (Phase 4 item 7) -- composed almost entirely
// from the reusable library: LightRig + PresentationScreen prefabs,
// PresentationController for slide sequencing, OrbitCameraController for
// the camera transitions between slides. The only project-specific code
// is the slide content itself (labels) and wiring three capabilities.
const ExperienceSDK = window.AppMageExperienceSDK;

class PresentationEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    const { MeshBuilder, Vector3 } = ctx.babylon;

    const [prefabsModule, cameraModule, presentationModule] = await Promise.all([
      ctx.loadModule("library/prefabs"),
      ctx.loadModule("library/controllers/orbit-camera"),
      ctx.loadModule("library/controllers/presentation"),
    ]);

    const prefabs = prefabsModule.definition.create(ctx);
    const world = new ExperienceSDK.World(ctx);

    prefabs.LightRig.instantiate(ctx, { ambientIntensity: 0.5, keyIntensity: 0.6 });

    const ground = prefabs.EnvironmentGround.instantiate(ctx, { id: "presentationFloor", size: 12, color: [0.08, 0.08, 0.1] });
    world.addEntity(ground);

    const slides = [
      { title: "Welcome", position: [0, 1.2, -3] },
      { title: "Reusable Library", position: [4, 1.2, -2] },
      { title: "Asset Engine", position: [-4, 1.2, -2] },
    ];
    const screens = slides.map((slide, i) => {
      const screen = prefabs.PresentationScreen.instantiate(ctx, { id: `screen-${i}`, position: slide.position, color: i === 0 ? [0.1, 0.3, 0.5] : [0.15, 0.15, 0.18] });
      world.addEntity(screen);
      return screen;
    });

    const orbitCamera = cameraModule.definition.create(ctx);
    orbitCamera.attach(ctx, ctx.scene.activeCamera);
    world.installSystem("OrbitCameraController", orbitCamera); // reuses World's own per-frame update(dt) ticking -- no extra render-loop wiring needed
    orbitCamera.initialize?.();
    orbitCamera.start?.();

    const presentation = presentationModule.definition.create(ctx, slides);
    presentation.onSlideChange = (slide, index) => {
      screens.forEach((s, i) => { s.mesh.material.emissiveColor = i === index ? new ctx.babylon.Color3(0.1, 0.3, 0.5) : new ctx.babylon.Color3(0.15, 0.15, 0.18); s.mesh.material.diffuseColor = s.mesh.material.emissiveColor; });
      orbitCamera.focus({ mesh: screens[index].mesh }, 4, 0.8);
    };
    presentation.goto(0);

    ctx.registerCapability("presentationNext", () => presentation.next());
    ctx.registerCapability("presentationPrev", () => presentation.prev());
    ctx.registerCapability("presentationGoto", (index) => presentation.goto(index));

    return world;
  }
}

window.__appmageEntryPointClass = PresentationEntryPoint;
