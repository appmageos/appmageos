// Outdoor/exploration environment (Phase 4 item 7 + Phase 3's Asset
// Engine acceptance test) -- now composed primarily from the reusable
// library: EnvironmentGround/LightRig/Tree/Building/Planet prefabs. Proves
// the same things Phase 3 proved (Asset Engine hot-swap) PLUS that the
// library's asset-backed prefabs compose cleanly with a real project.
const ExperienceSDK = window.AppMageExperienceSDK;

class OutdoorSceneEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    const { definition } = await ctx.loadModule("library/prefabs");
    const prefabs = definition.create(ctx);
    const world = new ExperienceSDK.World(ctx);

    prefabs.LightRig.instantiate(ctx, { ambientIntensity: 0.6, keyIntensity: 0.7 });

    const ground = prefabs.EnvironmentGround.instantiate(ctx, { id: "ground", size: 16, color: [0.25, 0.35, 0.2] });
    world.addEntity(ground);

    const tree = prefabs.Tree.instantiate(ctx, { id: "tree", style: "conifer", position: [-1.5, 0.6, 0] });
    world.addEntity(tree);

    // The "rock" uses the generic Planet prefab (sphere + optional real
    // texture hot-swap) -- proves a prefab never bakes in what kind of
    // "thing" it represents, only geometry + an asset requirement shape.
    const rock = prefabs.Planet.instantiate(ctx, { id: "rock", radius: 0.5, color: [0.5, 0.5, 0.5], textureTags: ["rock"], position: [0, 0.5, 0] });
    world.addEntity(rock);

    const building = prefabs.Building.instantiate(ctx, { id: "building", style: "generic", position: [1.6, 0.6, 0] });
    world.addEntity(building);

    ctx.registerCapability("getAssetStatus", () => ctx.assets.list());

    return world;
  }
}

window.__appmageEntryPointClass = OutdoorSceneEntryPoint;
