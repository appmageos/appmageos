// Novel-project test entrypoint (per the "prove we're not building
// hard-coded demos" requirement): nucleus + orbiting electrons, written the
// same way any other entrypoint is, using only SDK primitives already
// exercised by solar-system.js (Entity/Component/World/EntryPoint,
// ctx.registerCapability, and now the shared reloadable "library/systems/orbital"
// module). Nothing atom-specific exists anywhere in the runtime/SDK/native
// layer; this file is the entire "atom" concept.
const ExperienceSDK = window.AppMageExperienceSDK;

class AtomEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    const { MeshBuilder, StandardMaterial, Color3, PointLight, Vector3 } = ctx.babylon;
    ctx.state.set("simSpeed", 1);

    const world = new ExperienceSDK.World(ctx);

    const { definition: orbitalModule } = await ctx.loadModule("library/systems/orbital");
    const orbitSystem = orbitalModule.create(ctx);
    world.installSystem("OrbitSystem", orbitSystem);
    orbitSystem.initialize();
    orbitSystem.start();
    ctx.registerReloadableSystem("library/systems/orbital", "OrbitSystem");

    // Nucleus: a small cluster of protons/neutrons, not a single sphere --
    // still just Entity+primitive mesh, nothing new.
    const nucleusDefs = [
      { id: "proton-1", offset: [0.15, 0, 0], color: [0.9, 0.3, 0.3] },
      { id: "proton-2", offset: [-0.1, 0.12, 0], color: [0.9, 0.3, 0.3] },
      { id: "neutron-1", offset: [0, -0.12, 0.1], color: [0.6, 0.6, 0.6] },
      { id: "neutron-2", offset: [0.05, 0.08, -0.13], color: [0.6, 0.6, 0.6] },
    ];
    for (const def of nucleusDefs) {
      const mesh = MeshBuilder.CreateSphere(def.id, { diameter: 0.4 }, ctx.scene);
      mesh.position = new Vector3(...def.offset);
      const mat = new StandardMaterial(`${def.id}Mat`, ctx.scene);
      mat.diffuseColor = new Color3(...def.color);
      mesh.material = mat;
      world.addEntity(new ExperienceSDK.Entity(def.id, { mesh }));
    }
    new PointLight("nucleusLight", Vector3.Zero(), ctx.scene).intensity = 0.7;

    const electronDefs = [
      { id: "electron-1", radius: 2, speed: 1.5, tilt: 0 },
      { id: "electron-2", radius: 2, speed: 1.5, tilt: Math.PI / 3 },
      { id: "electron-3", radius: 2.8, speed: 1.0, tilt: (2 * Math.PI) / 3 },
    ];
    for (const def of electronDefs) {
      const mesh = MeshBuilder.CreateSphere(def.id, { diameter: 0.25 }, ctx.scene);
      const mat = new StandardMaterial(`${def.id}Mat`, ctx.scene);
      mat.emissiveColor = new Color3(0.3, 0.6, 1);
      mesh.material = mat;
      world.addEntity(new ExperienceSDK.Entity(def.id, { mesh }));
      orbitSystem.registerOrbit(def.id, { radius: def.radius, speed: def.speed, tilt: def.tilt });
    }

    ctx.registerCapability("setSimSpeed", (value) => {
      ctx.state.set("simSpeed", Number(value));
      return { ok: true, simSpeed: Number(value) };
    });

    // "regions" input mode live test: only the nucleus's proton-1 should be
    // clickable when this entrypoint runs on an overlay surface --
    // everything else (the rest of the desktop, the electrons, the other
    // nucleus particles) must stay click-through.
    if (ctx.isOverlay) {
      ctx.surface.setInputMode("regions");
      ctx.surface.registerInteractive("proton-1", { paddingPx: 30 });
    }
    ctx.registerCapability("addElectron", () => {
      const n = world.listEntities().filter((id) => id.startsWith("electron-")).length + 1;
      const id = `electron-${n}`;
      const mesh = MeshBuilder.CreateSphere(id, { diameter: 0.25 }, ctx.scene);
      const mat = new StandardMaterial(`${id}Mat`, ctx.scene);
      mat.emissiveColor = new Color3(0.3, 0.6, 1);
      mesh.material = mat;
      world.addEntity(new ExperienceSDK.Entity(id, { mesh }));
      orbitSystem.registerOrbit(id, { radius: 2 + n * 0.4, speed: 1.2, tilt: n });
      ctx.scheduler.invalidate();
      return { ok: true, entityId: id };
    });

    return world;
  }
}

window.__appmageEntryPointClass = AtomEntryPoint;
