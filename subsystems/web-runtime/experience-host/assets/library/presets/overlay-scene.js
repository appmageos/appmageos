// Reusable library preset: "library/presets/overlay-scene" (2026-09-16
// Experience UX/behavior completion pass, item 2).
//
// PURPOSE: overlay is a first-class presentation mode (a transparent
// gtk4-layer-shell surface composited directly over the real desktop, see
// sdk/surface.js's header) and must look good against ARBITRARY desktop
// content -- a bright wallpaper, a dark terminal, a busy browser window.
// Every earlier overlay entrypoint (outdoor-scene's rock/tree, overlay-
// interactive.js) hand-rolled its own lighting/background/camera setup;
// this promotes that into one reusable call so a new overlay entrypoint
// gets a safe, tasteful look by default instead of reinventing it (and
// getting it wrong -- a flat/harsh/unframed overlay is the "static debug
// scene" failure mode item 3 warns about, just in overlay's specific
// form).
//
// USAGE (from an entrypoint's mount(ctx), AFTER entities are added to the
// World):
//   const { definition } = await ctx.loadModule("library/presets/overlay-scene");
//   const preset = definition.create(ctx);
//   preset.apply(world, { cameraController });
//
// WHAT THIS DOES NOT DO: it never adds an opaque background plane, never
// forces a specific camera angle beyond framing, and never assumes any
// particular entity shape -- it only sets up lighting/background/framing
// that works regardless of what a project put in the World. A project
// needing a genuinely different look (e.g. deliberately moody single-light
// drama) should skip this preset and light the scene itself -- this is a
// sensible default, not a mandatory pipeline stage.
AppMageExperience.defineModule({
  id: "library/presets/overlay-scene",

  create(ctx) {
    const { HemisphericLight, PointLight, Vector3, Color3, Color4 } = ctx.babylon;

    // A plain object, not an ExperienceSDK.Controller subclass -- this
    // preset has no attach/target lifecycle (it runs once, synchronously,
    // from mount()), and `ctx` is already available via this factory
    // function's own closure, so there is no need for Controller's
    // attach(ctx, target)-sets-this.ctx indirection here.
    const controller = {
      _lights: [],
      /**
       * `world`: the entrypoint's live World (used for auto-framing and to
       * find a rim-light-worthy bounding volume). `cameraController`: an
       * already-created library/controllers/orbit-camera instance (optional
       * -- if given, its frameWorldBounds() is used for automatic framing;
       * if omitted, framing is skipped and the caller's own camera position
       * is left alone).
       */
      apply(world, { cameraController, paddingFactor = 1.8 } = {}) {
        const scene = ctx.scene;

        // Transparent world background (item 2's "transparent world
        // background" + "no opaque full-screen plane unless explicitly
        // required"). alpha=0 lets the native WebView's own alpha=0
        // background (already set for overlay surfaces at the native layer,
        // see sdk/surface.js's header) show real desktop content through
        // every unrendered pixel. A project that explicitly wants an opaque
        // backplate should add its own EnvironmentGround/PresentationScreen
        // AFTER calling apply() -- this preset only ever clears to
        // transparent, never paints over what a project already built.
        if (scene.clearColor && Color4) scene.clearColor = new Color4(0, 0, 0, 0);

        // Strong but tasteful 3-point lighting (item 2): a soft ambient
        // fill so nothing on an overlay ever reads as pure black against a
        // dark desktop, a brighter key light for real shading/depth, and a
        // dim, offset rim light so edges stay legible against a BRIGHT
        // desktop background too (a flat-lit object on a white wallpaper
        // loses its silhouette without one). Deliberately modest
        // intensities -- overlay content sits directly on top of real
        // desktop UI, so it must read as "an object floating there," never
        // as a glowing/overexposed sticker.
        const fill = new HemisphericLight("overlayPresetFill", new Vector3(0, 1, 0), scene);
        fill.intensity = 0.55;
        const key = new PointLight("overlayPresetKey", new Vector3(2, 3, -2), scene);
        key.intensity = 0.9;
        const rim = new PointLight("overlayPresetRim", new Vector3(-2.5, 1.5, 2.5), scene);
        rim.intensity = 0.35;
        if (Color3) rim.diffuse = new Color3(0.85, 0.9, 1);
        this._lights = [fill, key, rim];

        // Automatic framing (item 10, reused here rather than duplicated --
        // see library/controllers/orbit-camera's frameWorldBounds): safe
        // margins come from paddingFactor backing the camera off beyond a
        // tight fit, not from guessing screen-pixel coordinates (which this
        // preset has no access to -- ExperienceSurface's own
        // registerInteractive/paddingPx is the screen-pixel-margin
        // mechanism, orthogonal to this 3D-world-space one).
        if (cameraController?.frameWorldBounds) {
          cameraController.frameWorldBounds(world, { paddingFactor, durationSec: 0 });
        }

        return { ok: true, lightsAdded: this._lights.map((l) => l.name) };
      },

      dispose() {
        for (const light of this._lights || []) light.dispose();
        this._lights = [];
      },
    };
    return controller;
  },

  dispose(instance) { instance.dispose(); },
});
