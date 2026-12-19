// Entrypoint: "failure-modes" -- fixture for the "agent flying blind"
// acceptance test (2026-09-16, "agent-operable failures" pass). Exists
// ONLY to deliberately trigger real asset/model/capability failures on
// demand through the SAME public capability-invocation surface (
// runtime.invoke) a real project uses, so the acceptance test can prove
// every failure mode reaches a structured terminal state reachable
// through public RPC alone -- nothing here is itself part of the
// structured-failure-surface implementation (that lives in sdk/asset-set.
// js, experience-context.js, experience-runtime.html, AssetEngineService.
// js -- this file only exercises it).
const ExperienceSDK = window.AppMageExperienceSDK;

class FailureModesEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    const { MeshBuilder, StandardMaterial, Color3 } = ctx.babylon;
    const world = new ExperienceSDK.World(ctx);

    function makePlaceholder(id) {
      const mesh = MeshBuilder.CreateBox(id, { size: 0.5 }, ctx.scene);
      const mat = new StandardMaterial(`${id}Mat`, ctx.scene);
      mat.diffuseColor = new Color3(0.5, 0.5, 0.5);
      mesh.material = mat;
      return world.addEntity(new ExperienceSDK.Entity(id, { mesh }));
    }

    // Scenario 1: missing asset -- a spec no provider can ever match.
    ctx.registerCapability("triggerMissingAsset", () => {
      const entity = makePlaceholder("missing-asset-entity");
      ctx.assets.requireModel("missing-asset", { type: "model", tags: ["definitely-not-a-real-tag-xyz-12345"] }, entity, { timeoutMs: 8000, modelTimeoutMs: 8000 });
      return { ok: true };
    });

    // Scenario 4/5: invalid GLB / model-load failure -- the SEED
    // provider's own content is real JSON (a primitive-composite
    // descriptor, see BuiltInSeedProvider.js), which resolves/downloads
    // successfully (a real, valid asset by the Asset Engine's own
    // definition) but is NOT valid GLB/glTF data -- Babylon's loader must
    // reject it with a real parse error, deterministically, no network
    // dependency.
    ctx.registerCapability("triggerInvalidGlb", () => {
      const entity = makePlaceholder("invalid-glb-entity");
      ctx.assets.requireModel("invalid-glb", { type: "model", tags: ["tree", "conifer"] }, entity, { timeoutMs: 8000, modelTimeoutMs: 8000 });
      return { ok: true };
    });

    // Scenario 7: async capability rejection -- a capability that always
    // throws, proving runtime.invoke's await-and-record-structured-error
    // path (not `{}`, not silently dropped).
    ctx.registerCapability("alwaysRejects", async () => {
      await Promise.resolve(); // force a real microtask boundary -- this must behave identically to a capability that does real async work before failing
      throw Object.assign(new Error("deliberate test failure"), { code: "DELIBERATE_TEST_FAILURE" });
    });

    // Generic status query -- the ONE thing an agent needs: "what is the
    // current state of this logical asset requirement."
    ctx.registerCapability("getAssetStatus", (logicalId) => ctx.assets.get(logicalId));
    ctx.registerCapability("getRecordedErrors", () => ctx.getErrors());

    return world;
  }
}

window.__appmageEntryPointClass = FailureModesEntryPoint;
