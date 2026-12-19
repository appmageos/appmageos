// Reusable library Prefabs: "library/prefabs" (Phase 4).
//
// PURPOSE: a small, representative set of parameterized Entity factories
// proving composition -- an entrypoint asks for a PrimitiveObject/Tree/
// Building/etc instead of hand-rolling MeshBuilder calls, and gets a real
// Entity back, already added to nothing (caller does world.addEntity) so
// the caller keeps control of ids/placement/lifecycle.
//
// Asset-backed prefabs (Tree/Building/Planet) declare a generic
// {type, tags, style} requirement through ctx.assets -- they never
// reference a specific provider or asset id. They start on a primitive
// placeholder immediately and hot-swap when the Asset Engine resolves a
// real asset, exactly like default-project/src/entrypoints/outdoor-scene.js
// does today, just generalized into reusable factories.
//
// USAGE:
//   const { definition } = await ctx.loadModule("library/prefabs");
//   const prefabs = definition.create(ctx);
//   const tree = prefabs.Tree.instantiate(ctx, { id: "tree-1", position: [1,0,0] });
//   world.addEntity(tree);
AppMageExperience.defineModule({
  id: "library/prefabs",

  create(ctx) {
    const { MeshBuilder, StandardMaterial, Color3, HemisphericLight, PointLight, Vector3, DynamicTexture } = ctx.babylon;
    const Entity = AppMageExperienceSDK.Entity;
    const Prefab = AppMageExperienceSDK.Prefab;

    const applyPosition = (mesh, position) => {
      if (!position) return;
      mesh.position.x = position[0] ?? 0;
      mesh.position.y = position[1] ?? 0;
      mesh.position.z = position[2] ?? 0;
    };

    /** A single primitive mesh with a flat color material -- the base every other prefab here builds on, and a reasonable placeholder on its own. */
    const PrimitiveObject = new Prefab((context, { id, shape = "box", size = 1, color = [0.6, 0.6, 0.6], position } = {}) => {
      const builders = { box: () => MeshBuilder.CreateBox(id, { size }, context.scene), sphere: () => MeshBuilder.CreateSphere(id, { diameter: size }, context.scene), cylinder: () => MeshBuilder.CreateCylinder(id, { height: size, diameter: size * 0.6 }, context.scene), cone: () => MeshBuilder.CreateCylinder(id, { height: size, diameterTop: 0, diameterBottom: size * 0.8 }, context.scene) };
      const mesh = (builders[shape] || builders.box)();
      const mat = new StandardMaterial(`${id}Mat`, context.scene);
      mat.diffuseColor = new Color3(...color);
      mesh.material = mat;
      applyPosition(mesh, position);
      return new Entity(id, { mesh });
    });

    /**
     * A flat, always-facing (billboard) plane with real rendered text --
     * promoted from the water-cycle arbitrary-composition test (an
     * explicit gap: PresentationScreen has no way to show text). Uses a
     * DynamicTexture (a 2D canvas drawn onto a plane), not the Babylon GUI
     * module, which this pass doesn't otherwise need.
     * setText(newText) updates the same mesh in place -- no new Entity, no
     * flicker -- for labels whose content changes over an Experience's
     * lifetime (e.g. a stage name during a sequence).
     */
    const Label = new Prefab((context, { id, text = "", width = 2, height = 0.5, fontSize = 48, color = "white", background = "#00000080", position, billboard = true } = {}) => {
      const texture = new DynamicTexture(`${id}Tex`, { width: 512, height: 128 }, context.scene, false);
      const draw = (value) => {
        texture.clear();
        texture.drawText(value, null, null, `bold ${fontSize}px sans-serif`, color, background, true, true);
      };
      draw(text);
      const mesh = MeshBuilder.CreatePlane ? MeshBuilder.CreatePlane(id, { width, height }, context.scene) : MeshBuilder.CreateBox(id, { width, height, depth: 0.02 }, context.scene);
      const mat = new StandardMaterial(`${id}Mat`, context.scene);
      mat.diffuseTexture = texture;
      mat.emissiveTexture = texture;
      mat.diffuseTexture.hasAlpha = true;
      mat.useAlphaFromDiffuseTexture = true;
      mesh.material = mat;
      if (billboard) mesh.billboardMode = 7; // Babylon's AbstractMesh.BILLBOARDMODE_ALL -- not worth exporting AbstractMesh just for this one constant
      applyPosition(mesh, position);
      const entity = new Entity(id, { mesh });
      entity.setText = (newText) => draw(newText);
      return entity;
    });

    /** A large flat ground plane -- the base every outdoor/presentation scene needs. */
    const EnvironmentGround = new Prefab((context, { id = "ground", size = 20, color = [0.25, 0.35, 0.2] } = {}) => {
      const mesh = MeshBuilder.CreateGround ? MeshBuilder.CreateGround(id, { width: size, height: size }, context.scene) : MeshBuilder.CreateBox(id, { width: size, height: 0.05, depth: size }, context.scene);
      const mat = new StandardMaterial(`${id}Mat`, context.scene);
      mat.diffuseColor = new Color3(...color);
      mesh.material = mat;
      return new Entity(id, { mesh });
    });

    /** One hemispheric ambient light + one point key light -- the "just give me reasonable lighting" prefab. Not an Entity (lights aren't meshes) -- returns the raw Babylon light handles for callers who need to tune them. */
    const LightRig = new Prefab((context, { ambientIntensity = 0.5, keyIntensity = 0.7, keyPosition = [0, 4, 0] } = {}) => {
      const ambient = new HemisphericLight("lightRigAmbient", new Vector3(0, 1, 0), context.scene);
      ambient.intensity = ambientIntensity;
      const key = new PointLight("lightRigKey", new Vector3(...keyPosition), context.scene);
      key.intensity = keyIntensity;
      return { ambient, key };
    });

    /** A flat panel entity intended as a presentation/label surface -- content rendering (text/image) is caller-owned; this prefab only places the physical surface. */
    const PresentationScreen = new Prefab((context, { id = "screen", width = 4, height = 2.25, position, color = [0.05, 0.05, 0.08] } = {}) => {
      const mesh = MeshBuilder.CreatePlane ? MeshBuilder.CreatePlane(id, { width, height }, context.scene) : MeshBuilder.CreateBox(id, { width, height, depth: 0.05 }, context.scene);
      const mat = new StandardMaterial(`${id}Mat`, context.scene);
      mat.diffuseColor = new Color3(...color);
      mat.emissiveColor = new Color3(...color);
      mesh.material = mat;
      applyPosition(mesh, position);
      return new Entity(id, { mesh });
    });

    /** Asset-backed prefab helper: renders `placeholderFactory()` immediately, requires a real asset via ctx.assets, and applies `applyResolved(entity, resolved)` when/if one arrives. Shared by Tree/Building/Planet/Vehicle below -- not itself exported, since it needs a concrete placeholder+apply pair to be useful. */
    function assetBackedEntity(context, { id, placeholderFactory, assetSpec, applyResolved }) {
      const entity = placeholderFactory();
      if (context.assets && assetSpec) {
        context.assets.require(id, assetSpec, {
          onReady: (resolved) => { Promise.resolve().then(() => applyResolved?.(entity, resolved)).catch(() => { /* keep the placeholder on failure */ }); },
        });
      }
      return entity;
    }

    /**
     * Generic real-model apply helper (2026-09-16 "make Experience
     * practical" pass): loads whatever `resolved.localPath` points to as a
     * GLB via ctx.assets.loadModel() and attaches it via
     * entity.attachModel(), replacing the primitive placeholder. Shared by
     * Tree/Building below (previously both were permanent no-ops -- "no
     * model-format loader yet" -- now genuinely wired, generically; this
     * function has no idea what a "tree" or "building" IS, it just loads
     * and attaches whatever model resolved). Falls back to keeping the
     * placeholder (via assetBackedEntity's own catch) if the resolved
     * asset isn't a loadable GLB -- not every provider match for a
     * `{type:"model"}` spec is guaranteed to be one.
     */
    async function applyRealModel(context, entity, resolved, { targetSize = 1.4 } = {}) {
      const container = await context.assets.loadModel(resolved.localPath, { pluginExtension: ".glb" });
      entity.attachModel(container, { babylon: context.babylon, targetSize, metadata: resolved.metadata });
    }

    const Tree = new Prefab((context, { id, style = "conifer", position } = {}) => assetBackedEntity(context, {
      id,
      placeholderFactory: () => {
        const mesh = MeshBuilder.CreateCylinder(id, { height: 1.2, diameterTop: 0, diameterBottom: 0.7 }, context.scene);
        const mat = new StandardMaterial(`${id}Mat`, context.scene);
        mat.diffuseColor = new Color3(0.15, 0.4, 0.15);
        mesh.material = mat;
        applyPosition(mesh, position);
        return new Entity(id, { mesh });
      },
      assetSpec: { type: "model", tags: ["tree", "plant"], style },
      applyResolved: (entity, resolved) => applyRealModel(context, entity, resolved, { targetSize: 2 }),
    }));

    const Building = new Prefab((context, { id, style = "generic", position } = {}) => assetBackedEntity(context, {
      id,
      placeholderFactory: () => {
        const mesh = MeshBuilder.CreateBox(id, { width: 1.4, height: 1.2, depth: 1.4 }, context.scene);
        const mat = new StandardMaterial(`${id}Mat`, context.scene);
        mat.diffuseColor = new Color3(0.8, 0.75, 0.65);
        mesh.material = mat;
        applyPosition(mesh, position);
        return new Entity(id, { mesh });
      },
      assetSpec: { type: "model", tags: ["building", "structure"], style },
      applyResolved: (entity, resolved) => applyRealModel(context, entity, resolved, { targetSize: 2.2 }),
    }));

    const Planet = new Prefab((context, { id, radius = 1, color = [0.5, 0.5, 0.8], textureTags, textureText, position } = {}) => assetBackedEntity(context, {
      id,
      placeholderFactory: () => {
        const mesh = MeshBuilder.CreateSphere(id, { diameter: radius * 2 }, context.scene);
        const mat = new StandardMaterial(`${id}Mat`, context.scene);
        mat.diffuseColor = new Color3(...color);
        mesh.material = mat;
        applyPosition(mesh, position);
        return new Entity(id, { mesh });
      },
      // `textureText` (free-text search, e.g. "burned ground") is more
      // reliable than `textureTags` -- real bug found live (2026-09-16):
      // tags matching requires the query tag to be a LITERAL entry in the
      // asset's own tags array (an AND across every tag given), which a
      // caller can't predict without already knowing the exact upstream
      // tag vocabulary (confirmed live: a real "Moon Macro 01" texture's
      // own tags are "rough/dirt/course/exterior/regolith/dusted/lunar/
      // extraterrestrial/space" -- neither "moon" nor "macro" literally,
      // even though both words are right there in its own name). Prefer
      // textureText for anything beyond an exact, already-known tag.
      assetSpec: textureText ? { type: "texture", text: textureText } : textureTags ? { type: "texture", tags: textureTags } : null,
      // Real bug found live (2026-09-16): `file://` is unconditionally
      // blocked by WebKit from an http(s)-served page (confirmed live,
      // same root cause already documented in AssetSet.loadModel()'s own
      // header) -- this prefab silently kept its flat-color placeholder
      // forever instead of ever showing a real texture. Same
      // /experience-asset-cache/<hash> same-origin rewrite as loadModel()
      // uses fixes it here too.
      applyResolved: (entity, resolved) => {
        const hash = String(resolved.localPath).split("/").pop();
        entity.mesh.material.diffuseTexture = new context.babylon.Texture(`/experience-asset-cache/${hash}`, context.scene);
      },
    }));

    /**
     * Racing (Phase 4): a vehicle body placeholder that genuinely swaps
     * its mesh when a matching asset resolves -- proving item 8's
     * requirement (model swap without losing controller/entity identity)
     * for real, not just structurally. `entity` stays the SAME object and
     * `entity.mesh` stays a live reference a VehicleController can keep
     * driving uninterrupted (the controller reads `this.target.mesh`
     * fresh every frame, never caches it) -- only the mesh THIS Entity
     * points to changes, in place, preserving its current position/heading.
     */
    const Vehicle = new Prefab((context, { id, style = "generic", color = [0.7, 0.15, 0.15], position } = {}) => assetBackedEntity(context, {
      id,
      placeholderFactory: () => {
        const mesh = MeshBuilder.CreateBox(id, { width: 0.9, height: 0.4, depth: 1.8 }, context.scene);
        const mat = new StandardMaterial(`${id}Mat`, context.scene);
        mat.diffuseColor = new Color3(...color);
        mesh.material = mat;
        applyPosition(mesh, position);
        mesh.position.y += 0.2;
        return new Entity(id, { mesh });
      },
      assetSpec: { type: "model", tags: ["vehicle", "car"], style },
      applyResolved: async (entity, resolved) => {
        // Real swap: fetch the resolved asset's own content (works for the
        // seed provider's primitive-composite JSON today; a real glTF
        // provider would need its own loader here instead -- this prefab
        // doesn't know or care which, it just needs SOME real geometry
        // description at `resolved.localPath`) and rebuild the body mesh
        // from its first part, preserving the entity's current transform.
        const res = await fetch(`file://${resolved.localPath}`);
        const content = await res.json();
        const part = content?.parts?.[0];
        if (!part) return;
        const oldMesh = entity.mesh;
        const newMesh = MeshBuilder.CreateBox(`${id}-swapped`, { width: part.width ?? 0.9, height: part.height ?? 0.4, depth: part.depth ?? 1.8 }, context.scene);
        newMesh.position.copyFrom(oldMesh.position);
        newMesh.rotation.copyFrom(oldMesh.rotation);
        const mat = new StandardMaterial(`${id}-swappedMat`, context.scene);
        mat.diffuseColor = new Color3(...(part.color || color));
        newMesh.material = mat;
        oldMesh.dispose();
        entity.mesh = newMesh; // same Entity, same controller reference to `entity` -- only the mesh it points to changed
      },
    }));

    /** A flat marker disc -- the "track/checkpoint helper" (item 2): a visual placement aid for library/systems/checkpoint's course definitions. Purely visual; the actual enter-detection radius is whatever CheckpointSystem.defineCourse() was given, independent of this mesh's size. */
    const Checkpoint = new Prefab((context, { id, radius = 1.5, color = [0.9, 0.8, 0.2], position } = {}) => {
      const mesh = MeshBuilder.CreateCylinder(id, { height: 0.08, diameter: radius * 2 }, context.scene);
      const mat = new StandardMaterial(`${id}Mat`, context.scene);
      mat.diffuseColor = new Color3(...color);
      mat.emissiveColor = new Color3(...color.map((c) => c * 0.4));
      mesh.material = mat;
      applyPosition(mesh, position);
      return new Entity(id, { mesh });
    });

    return { PrimitiveObject, EnvironmentGround, LightRig, PresentationScreen, Label, Tree, Building, Planet, Vehicle, Checkpoint };
  },
});
