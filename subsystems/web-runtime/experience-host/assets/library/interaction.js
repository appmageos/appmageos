// Reusable library module: "library/interaction" (2026-09-16 Experience
// UX/behavior completion pass, item 3 -- "click/select interactions" as an
// easy default, not something every project hand-rolls with raw
// ActionManager wiring).
//
// PURPOSE: click/hover selection is one of the "should not feel like a
// static debug scene" defaults item 3 asks for. Uses ONLY what's already
// bundled (ActionManager/ExecuteCodeAction, see build-tools/entry.js) --
// no new Babylon subsystem, no GUI module.
//
// USAGE (from an entrypoint's mount(ctx)):
//   const { definition } = await ctx.loadModule("library/interaction");
//   const interaction = definition.create(ctx);
//   interaction.makeSelectable(entity, {
//     onSelect: (entity) => cameraController.focus(entity),
//     highlightColor: [1, 0.85, 0.2],
//   });
//
// A project that needs no interaction (a purely ambient/decorative
// Experience) simply never calls this -- nothing here runs unless invoked,
// matching item 3's "do not force every capability into every Experience."
AppMageExperience.defineModule({
  id: "library/interaction",

  create(ctx) {
    const { ActionManager, ExecuteCodeAction, Color3 } = ctx.babylon;
    const registered = new Map(); // entityId -> { originalEmissive }

    return {
      /**
       * Wires pointer-over/out (hover highlight) and pointer-pick (select)
       * on `entity.mesh`. `onSelect(entity)`/`onHover(entity, isHovering)`
       * are both optional -- a caller wanting only a hover highlight with
       * no click behavior can omit onSelect, and vice versa. Idempotent:
       * calling twice on the same entity replaces its previous wiring
       * rather than stacking actions.
       */
      makeSelectable(entity, { onSelect, onHover, highlightColor = [1, 0.85, 0.3] } = {}) {
        if (!entity?.mesh) return { ok: false, reason: "entity_has_no_mesh" };
        const mesh = entity.mesh;
        if (!mesh.actionManager) mesh.actionManager = new ActionManager(ctx.scene);

        const mat = mesh.material;
        const original = mat?.emissiveColor ? mat.emissiveColor.clone() : null;
        registered.set(entity.id, { original });

        mesh.actionManager.registerAction(new ExecuteCodeAction(ActionManager.OnPointerOverTrigger, () => {
          if (mat && Color3) mat.emissiveColor = new Color3(...highlightColor).scale(0.35);
          ctx.scheduler?.invalidate();
          ctx.emitEvent?.("interaction.hover", { entityId: entity.id, state: "enter" }); // agents can see what the user is pointing at
          onHover?.(entity, true);
        }));
        mesh.actionManager.registerAction(new ExecuteCodeAction(ActionManager.OnPointerOutTrigger, () => {
          if (mat && original) mat.emissiveColor = original.clone();
          ctx.scheduler?.invalidate();
          ctx.emitEvent?.("interaction.hover", { entityId: entity.id, state: "leave" });
          onHover?.(entity, false);
        }));
        if (onSelect) {
          mesh.actionManager.registerAction(new ExecuteCodeAction(ActionManager.OnPickTrigger, () => {
            ctx.emitEvent?.("interaction.select", { entityId: entity.id }); // the user clicked/selected this entity
            onSelect(entity);
            ctx.scheduler?.invalidate();
          }));
        }
        return { ok: true };
      },

      /** Removes selection/hover wiring from `entity` -- does not dispose the mesh itself. */
      unmakeSelectable(entity) {
        if (!entity?.mesh?.actionManager) return;
        entity.mesh.actionManager.dispose();
        entity.mesh.actionManager = null;
        registered.delete(entity.id);
      },
    };
  },

  dispose() {},
});
