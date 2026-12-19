// Solar-system EntryPoint -- test content proving the SDK, not the SDK
// itself (spec §45: "every demo must prove the framework"). Small, imports/
// composes the SDK's Entity/Component/World rather than reimplementing
// anything ad hoc.

const ExperienceSDK = window.AppMageExperienceSDK;

class OrbitComponent extends ExperienceSDK.Component {
  constructor({ ctx, radius, speed }) {
    super();
    this.ctx = ctx;
    this.radius = radius;
    this.speed = speed;
    this.angle = Math.random() * Math.PI * 2;
  }
  update(dtSeconds) {
    const simSpeed = this.ctx.state.get("simSpeed") ?? 1;
    this.angle += this.speed * simSpeed * dtSeconds;
    this.entity.mesh.position.x = Math.cos(this.angle) * this.radius;
    this.entity.mesh.position.z = Math.sin(this.angle) * this.radius;
    this.entity.mesh.rotation.y += 0.6 * simSpeed * dtSeconds;
  }
}

class SolarSystemEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    const { MeshBuilder, StandardMaterial, Color3, PointLight, Vector3 } = ctx.babylon;
    ctx.state.set("simSpeed", 1);

    const world = new ExperienceSDK.World(ctx);

    const sunMesh = MeshBuilder.CreateSphere("sun", { diameter: 2 }, ctx.scene);
    const sunMat = new StandardMaterial("sunMat", ctx.scene);
    sunMat.emissiveColor = new Color3(1, 0.8, 0.2);
    sunMesh.material = sunMat;
    const SCALE_NOTE = "orbit sizes, speeds and body sizes are not to real scale";
    world.addEntity(new ExperienceSDK.Entity("sun", { mesh: sunMesh })).setFidelity("illustrative", SCALE_NOTE);
    new PointLight("sunLight", Vector3.Zero(), ctx.scene);

    const planetDefs = [
      { id: "mercury", radius: 3, size: 0.3, speed: 1.2, color: [0.6, 0.6, 0.6] },
      { id: "venus", radius: 4, size: 0.45, speed: 0.9, color: [0.9, 0.7, 0.3] },
      { id: "earth", radius: 5.5, size: 0.5, speed: 0.7, color: [0.2, 0.5, 1] },
      { id: "mars", radius: 7, size: 0.35, speed: 0.5, color: [0.8, 0.3, 0.2] },
      { id: "jupiter", radius: 9.5, size: 1.1, speed: 0.25, color: [0.8, 0.6, 0.4] },
      { id: "saturn", radius: 12, size: 0.9, speed: 0.18, color: [0.9, 0.8, 0.5] },
    ];

    for (const def of planetDefs) {
      const mesh = MeshBuilder.CreateSphere(def.id, { diameter: def.size }, ctx.scene);
      const mat = new StandardMaterial(`${def.id}Mat`, ctx.scene);
      mat.diffuseColor = new Color3(...def.color);
      mesh.material = mat;
      mesh.position.x = def.radius;
      const entity = world.addEntity(new ExperienceSDK.Entity(def.id, { mesh })).setFidelity("illustrative", SCALE_NOTE);
      entity.addComponent("orbit", new OrbitComponent({ ctx, radius: def.radius, speed: def.speed }));
    }

    let moonCount = 0;
    ctx.addMoon = (planetId) => {
      const planet = world.getEntity(planetId);
      if (!planet) return false;
      moonCount += 1;
      const moonId = `${planetId}-moon-${moonCount}`;
      const moonMesh = MeshBuilder.CreateSphere(moonId, { diameter: 0.15 }, ctx.scene);
      const moonMat = new StandardMaterial(`${moonId}Mat`, ctx.scene);
      moonMat.diffuseColor = new Color3(0.8, 0.8, 0.8);
      moonMesh.material = moonMat;
      moonMesh.parent = planet.mesh;
      const moonEntity = world.addEntity(new ExperienceSDK.Entity(moonId, { mesh: moonMesh })).setFidelity("illustrative", SCALE_NOTE);
      moonEntity.addComponent("orbit", new OrbitComponent({ ctx, radius: 0.8 + moonCount * 0.3, speed: 2 + moonCount }));
      ctx.scheduler.invalidate();
      return true;
    };

    ctx.world = world;
    return world;
  }
}

window.AppMageExperienceSDK.SolarSystemEntryPoint = SolarSystemEntryPoint;
