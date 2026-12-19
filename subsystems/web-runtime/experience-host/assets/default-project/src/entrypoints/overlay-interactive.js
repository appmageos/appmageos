// Interactive-overlay acceptance test entrypoint (Phase 5's "regions" input
// mode acceptance case): a floating 3D object and a label/button-like
// object on an overlay surface, with the real desktop visible and usable
// underneath everywhere except directly over those two objects. Nothing
// else in this file is special -- same SDK primitives (library/prefabs,
// ctx.surface) any other entrypoint uses.
const ExperienceSDK = window.AppMageExperienceSDK;

class OverlayInteractiveEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    const { PointLight, Vector3 } = ctx.babylon;
    const world = new ExperienceSDK.World(ctx);

    const { definition: prefabsModule } = await ctx.loadModule("library/prefabs");
    const prefabs = prefabsModule.create(ctx);

    const orb = prefabs.PrimitiveObject.instantiate(ctx, {
      id: "helper-orb", shape: "sphere", size: 0.8, color: [0.3, 0.6, 1], position: [-1.5, 0, 0],
    });
    world.addEntity(orb);

    const button = prefabs.Label.instantiate(ctx, {
      id: "helper-button", text: "Click me", width: 1.6, height: 0.5, position: [1.5, 0, 0], background: "#1a7f37cc",
    });
    world.addEntity(button);

    new PointLight("overlayLight", new Vector3(0, 3, -2), ctx.scene).intensity = 0.8;

    // Only these two objects are interactive; everywhere else on the
    // overlay stays click-through to the real desktop underneath (verifies
    // ctx.surface's "regions" input mode end to end).
    if (ctx.isOverlay) {
      ctx.surface.setInputMode("regions");
      ctx.surface.bindInteractiveRegion(orb, { id: "helper-orb", padding: 20 });
      ctx.surface.bindInteractiveRegion(button, { id: "helper-button", padding: 12 });
    }

    let clicks = 0;
    ctx.registerCapability("simulateClick", (entityId) => {
      // Runtime-Bridge-driven stand-in for a real native pointer click (no
      // synthetic-input path into the compositor exists here) -- proves the
      // SAME logical path a real click would exercise: the entity visually
      // responds and the event is observable via runtime.getWorldState.
      const entity = world.getEntity(entityId);
      if (!entity) return { ok: false, error: `Unknown entity: ${entityId}` };
      clicks += 1;
      if (entity.setText) entity.setText(`Clicked (${clicks})`);
      if (entity.mesh?.scaling) entity.mesh.scaling.setAll(1.15);
      ctx.state.set("lastClicked", entityId);
      ctx.scheduler.invalidate();
      return { ok: true, entityId, clicks };
    });

    // Disabling interaction returns the whole overlay to passthrough --
    // required by the acceptance test's "disabling returns to passthrough" case.
    ctx.registerCapability("disableInteraction", () => {
      ctx.surface.unregisterInteractive("helper-orb");
      ctx.surface.unregisterInteractive("helper-button");
      ctx.surface.setInputMode("passthrough");
      return { ok: true };
    });

    return world;
  }
}

window.__appmageEntryPointClass = OverlayInteractiveEntryPoint;
