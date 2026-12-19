// Entrypoint: "aquarium" -- a real, polished overlay Experience (v3,
// 2026-09-16). History: v1 was a bare 3-cone diagnostic (correctly
// rejected). v2 added real craftsmanship (textured-looking geometry,
// swimming fish, bubbles, seaweed) but boxed it inside a glass-walled
// tank sitting in the middle of the screen -- also correctly rejected
// ("no glass tank, think the desktop is the tank, fill the overlay").
// v3: no walls, no water-volume box -- open water spanning the whole
// overlay, real downloaded PolyHaven sand/grass textures on the seabed
// (via ctx.assets, now that the rootctl portal-URL bug is fixed), fish spread and swimming across
// the full screen.
//
// Real bug found live (2026-09-16): `new TransformNode(...)` can
// intermittently resolve to "undefined is not a constructor" in this
// bundled build -- a circular module-init-order issue between
// TransformNode and Mesh/AbstractMesh in Babylon's own dependency graph
// (already documented in sdk/entity.js's attachModel()). This file avoids
// `new TransformNode()` entirely -- every "pivot"/group parent below is a
// zero-size, invisible, unpickable Mesh (createPivot()) instead.
const ExperienceSDK = window.AppMageExperienceSDK;

class AquariumEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    const { MeshBuilder, StandardMaterial, Color3, Vector3, Texture } = ctx.babylon;
    const world = new ExperienceSDK.World(ctx);
    const scene = ctx.scene;

    const createPivot = (id) => {
      const node = MeshBuilder.CreateBox(id, { size: 0.001 }, scene);
      node.isVisible = false;
      node.isPickable = false;
      return node;
    };

    // Same-origin URL for a downloaded asset's content-addressed local
    // path -- file:// is blocked from this http(s)-served page (see
    // sdk/asset-set.js's loadModel() header for the confirmed-live
    // reason); GatewayServer's /experience-asset-cache/<hash> route is
    // the same rewrite requireModel() itself uses under the hood.
    const assetCacheUrl = (localPath) => `/experience-asset-cache/${String(localPath).split("/").pop()}`;

    const { definition: cameraModule } = await ctx.loadModule("library/controllers/orbit-camera");
    const cameraController = cameraModule.create(ctx);
    cameraController.attach(ctx, scene.activeCamera);
    world.installSystem("OrbitCameraController", cameraController);

    // ---- World scale: the whole overlay is open water, no boundary walls. ----
    const WORLD_W = 15, WORLD_H = 7.5, WORLD_D = 5;
    const FLOOR_Y = 0;

    // ---- Seabed: real downloaded sand texture, extends past the screen
    // edges on purpose so there is no visible "edge of the tank." --------
    const sandMat = new StandardMaterial("sandMat", scene);
    sandMat.diffuseColor = new Color3(0.85, 0.8, 0.72);
    sandMat.specularColor = new Color3(0.05, 0.05, 0.05);
    const sand = MeshBuilder.CreateBox("sand", { width: WORLD_W * 1.6, height: 0.3, depth: WORLD_D * 1.6 }, scene);
    sand.position = new Vector3(0, FLOOR_Y - 0.05, 0);
    sand.material = sandMat;

    // ---- A few low grassy ground-cover patches for texture variety. ----
    const grassMat = new StandardMaterial("grassMat", scene);
    grassMat.diffuseColor = new Color3(0.4, 0.55, 0.3);
    const grassPatchSpots = [
      [-WORLD_W * 0.3, -WORLD_D * 0.2, 1.6], [WORLD_W * 0.32, WORLD_D * 0.15, 1.3],
      [-WORLD_W * 0.12, WORLD_D * 0.3, 1.1], [WORLD_W * 0.1, -WORLD_D * 0.32, 1.4],
    ];
    for (const [x, z, size] of grassPatchSpots) {
      const patch = MeshBuilder.CreateDisc(`grassPatch-${x}-${z}`, { radius: size, tessellation: 16 }, scene);
      patch.rotation.x = Math.PI / 2;
      patch.position = new Vector3(x, FLOOR_Y + 0.06, z);
      patch.material = grassMat;
    }

    // ---- Real textures: download via the Asset Engine (now that
    // the portal-URL fix makes live PolyHaven search/download
    // actually work -- confirmed live with a real search+resolve+download
    // round trip before writing this) and apply once ready. Starts on
    // the flat colors above as an immediate placeholder, swaps in when
    // the real asset lands -- same require()/onReady contract every
    // asset-backed prefab in this codebase already uses. ----
    ctx.assets.require("sand-texture", { type: "texture", text: "beach sand" }, {
      onReady: (resolved) => {
        const tex = new Texture(assetCacheUrl(resolved.localPath), scene);
        tex.uScale = 6; tex.vScale = 6;
        sandMat.diffuseTexture = tex;
        sandMat.diffuseColor = new Color3(1, 1, 1);
      },
    });
    ctx.assets.require("grass-texture", { type: "texture", text: "leafy grass" }, {
      onReady: (resolved) => {
        const tex = new Texture(assetCacheUrl(resolved.localPath), scene);
        tex.uScale = 2; tex.vScale = 2;
        grassMat.diffuseTexture = tex;
        grassMat.diffuseColor = new Color3(1, 1, 1);
      },
    });

    // ---- Real downloaded decor: a treasure chest and a shipwreck, both
    // real Kenney Pirate Kit .glb models (via OSPortal's now-fixed
    // per-item zip extraction -- see KenneyCatalogAdapter.js's
    // MODEL_ITEMS), replacing the earlier procedural chest. -------------
    const chestPlaceholderMat = new StandardMaterial("chestPlaceholderMat", scene);
    chestPlaceholderMat.diffuseColor = new Color3(0.42, 0.24, 0.12);
    const chestPlaceholder = MeshBuilder.CreateBox("chest", { width: 0.9, height: 0.5, depth: 0.55 }, scene);
    chestPlaceholder.position = new Vector3(WORLD_W * 0.18, FLOOR_Y + 0.25, WORLD_D * 0.12);
    chestPlaceholder.material = chestPlaceholderMat;
    const chestEntity = world.addEntity(new ExperienceSDK.Entity("chest", { mesh: chestPlaceholder }));
    ctx.assets.requireModel("chest", { type: "model", text: "treasure chest" }, chestEntity, { targetSize: 0.9 });

    const wreckPlaceholderMat = new StandardMaterial("wreckPlaceholderMat", scene);
    wreckPlaceholderMat.diffuseColor = new Color3(0.3, 0.24, 0.18);
    const wreckPlaceholder = MeshBuilder.CreateBox("wreck", { width: 2.2, height: 1, depth: 0.9 }, scene);
    wreckPlaceholder.position = new Vector3(-WORLD_W * 0.32, FLOOR_Y + 0.5, -WORLD_D * 0.15);
    wreckPlaceholder.material = wreckPlaceholderMat;
    const wreckEntity = world.addEntity(new ExperienceSDK.Entity("wreck", { mesh: wreckPlaceholder }));
    ctx.assets.requireModel("wreck", { type: "model", text: "shipwreck" }, wreckEntity, { targetSize: 2.4 });

    // Real downloaded model (2026-09-16, asset-retrieval pass): a floating
    // rubber duck -- proves the full real-asset chain end-to-end (search
    // -> OSPortal's now-fixed multi-file-glTF packing -> download ->
    // requireModel -> attachModel -> the addAllToScene fix), not just
    // procedural geometry.
    const duckPlaceholderMat = new StandardMaterial("duckPlaceholderMat", scene);
    duckPlaceholderMat.diffuseColor = new Color3(0.95, 0.85, 0.1);
    const duckPlaceholder = MeshBuilder.CreateSphere("duck", { diameter: 0.5 }, scene);
    duckPlaceholder.position = new Vector3(-WORLD_W * 0.15, WORLD_H - 0.5, WORLD_D * 0.1);
    duckPlaceholder.material = duckPlaceholderMat;
    const duckEntity = world.addEntity(new ExperienceSDK.Entity("duck", { mesh: duckPlaceholder }));
    ctx.assets.requireModel("duck", { type: "model", text: "rubber duck toy" }, duckEntity, { targetSize: 0.6 });

    // ---- Seaweed (swaying), scattered across the full width -------------------------------------------------
    const seaweedMat = new StandardMaterial("seaweedMat", scene);
    seaweedMat.diffuseColor = new Color3(0.16, 0.55, 0.28);
    const seaweedSpots = [
      [-WORLD_W * 0.42, -WORLD_D * 0.25, 1.6], [-WORLD_W * 0.34, WORLD_D * 0.3, 2.0],
      [WORLD_W * 0.4, -WORLD_D * 0.1, 1.4], [WORLD_W * 0.3, WORLD_D * 0.35, 1.9],
      [-WORLD_W * 0.12, WORLD_D * 0.05, 1.7], [WORLD_W * 0.05, -WORLD_D * 0.3, 1.5],
      [WORLD_W * 0.46, WORLD_D * 0.15, 1.8], [-WORLD_W * 0.46, -WORLD_D * 0.35, 1.3],
    ];
    const seaweedEntries = seaweedSpots.map(([x, z, height], i) => {
      const base = createPivot(`seaweedBase-${i}`);
      base.position = new Vector3(x, FLOOR_Y + 0.3, z);
      const blade = MeshBuilder.CreateCylinder(`seaweed-${i}`, { height, diameterTop: 0.03, diameterBottom: 0.12, tessellation: 6 }, scene);
      blade.position = new Vector3(0, height / 2, 0);
      blade.material = seaweedMat;
      blade.parent = base;
      return { node: base, phase: Math.random() * Math.PI * 2, speed: 0.8 + Math.random() * 0.4, amp: 0.12 + Math.random() * 0.06 };
    });

    // ---- Named species (real Asset Engine search came up empty for
    // "discus fish"/"black shark fish"/"parrot fish" -- confirmed live,
    // both providers reachable, neither has fish-species models -- so
    // these are shaped/colored procedurally to actually resemble each
    // real species, not generic cone-fish palette-swaps.) --------------
    const makeStripeTexture = (id, baseHex, stripeHex, stripeCount) => {
      const tex = new (ctx.babylon.DynamicTexture)(id, { width: 256, height: 256 }, scene, false);
      const dc = tex.getContext();
      dc.fillStyle = baseHex; dc.fillRect(0, 0, 256, 256);
      dc.fillStyle = stripeHex;
      const w = 256 / (stripeCount * 2);
      for (let i = 0; i < stripeCount; i++) dc.fillRect(w * (i * 2 + 0.5), 0, w, 256);
      tex.update();
      return tex;
    };

    const buildDiscusFish = (id, { x, z, y }) => {
      const root = createPivot(id);
      const size = 0.85;
      const bodyMat = new StandardMaterial(`${id}BodyMat`, scene);
      bodyMat.diffuseTexture = makeStripeTexture(`${id}Tex`, "#c46a3a", "#7a3418", 5);
      bodyMat.specularColor = new Color3(0.2, 0.15, 0.1);
      // Discus are famously disc-shaped: nearly equal height/width, very
      // flat front-to-back -- the defining silhouette that separates them
      // from every other fish here.
      const body = MeshBuilder.CreateSphere(`${id}-body`, { diameterX: size * 0.28, diameterY: size, diameterZ: size, segments: 16 }, scene);
      body.rotation.z = Math.PI / 2;
      body.material = bodyMat;
      body.parent = root;
      const finMat = new StandardMaterial(`${id}FinMat`, scene);
      finMat.diffuseColor = new Color3(0.55, 0.25, 0.12);
      // Tall wraparound dorsal + anal fins (discus's other signature trait).
      for (const side of [1, -1]) {
        const fin = MeshBuilder.CreateCylinder(`${id}-fin${side}`, { height: size * 0.45, diameterTop: 0, diameterBottom: size * 0.75, tessellation: 3 }, scene);
        fin.rotation.z = Math.PI / 2;
        fin.position = new Vector3(0, side * size * 0.42, 0);
        fin.material = finMat;
        fin.parent = root;
      }
      const tailPivot = createPivot(`${id}-tailPivot`);
      tailPivot.position = new Vector3(-size * 0.42, 0, 0);
      tailPivot.parent = root;
      const tail = MeshBuilder.CreateCylinder(`${id}-tail`, { height: size * 0.3, diameterTop: 0, diameterBottom: size * 0.4, tessellation: 3 }, scene);
      tail.rotation.x = Math.PI / 2;
      tail.position = new Vector3(-size * 0.15, 0, 0);
      tail.material = finMat;
      tail.parent = tailPivot;
      root.position.set(x, y, z);
      return { root, tailPivot };
    };

    const buildBlackSharkFish = (id, { x, z, y }) => {
      const root = createPivot(id);
      const size = 1.1;
      // Freshwater "(red-tailed) black shark" aquarium fish: matte black
      // torpedo body, a tall shark-like dorsal fin, and a bright red tail
      // -- the exact combination that reads as "shark," not just "fish."
      const bodyMat = new StandardMaterial(`${id}BodyMat`, scene);
      bodyMat.diffuseColor = new Color3(0.05, 0.05, 0.06);
      bodyMat.specularColor = new Color3(0.25, 0.25, 0.25);
      const body = MeshBuilder.CreateSphere(`${id}-body`, { diameterX: size * 1.9, diameterY: size * 0.62, diameterZ: size * 0.5, segments: 12 }, scene);
      body.material = bodyMat;
      body.parent = root;
      const dorsal = MeshBuilder.CreateCylinder(`${id}-dorsal`, { height: size * 0.7, diameterTop: 0, diameterBottom: size * 0.55, tessellation: 3 }, scene);
      dorsal.rotation.z = Math.PI / 2;
      dorsal.position = new Vector3(size * 0.05, size * 0.4, 0);
      dorsal.material = bodyMat;
      dorsal.parent = root;
      const tailMat = new StandardMaterial(`${id}TailMat`, scene);
      tailMat.diffuseColor = new Color3(0.75, 0.12, 0.08);
      const tailPivot = createPivot(`${id}-tailPivot`);
      tailPivot.position = new Vector3(-size * 0.9, 0, 0);
      tailPivot.parent = root;
      const tail = MeshBuilder.CreateCylinder(`${id}-tail`, { height: size * 0.6, diameterTop: 0, diameterBottom: size * 0.7, tessellation: 3 }, scene);
      tail.rotation.x = Math.PI / 2;
      tail.position = new Vector3(-size * 0.3, 0, 0);
      tail.material = tailMat;
      tail.parent = tailPivot;
      for (const side of [1, -1]) {
        const fin = MeshBuilder.CreateCylinder(`${id}-fin${side}`, { height: size * 0.35, diameterTop: 0, diameterBottom: size * 0.3, tessellation: 3 }, scene);
        fin.rotation.x = (Math.PI / 2) * side;
        fin.position = new Vector3(size * 0.15, -size * 0.2, side * size * 0.3);
        fin.material = bodyMat;
        fin.parent = root;
      }
      root.position.set(x, y, z);
      return { root, tailPivot };
    };

    const buildParrotFish = (id, { x, z, y }) => {
      const root = createPivot(id);
      const size = 0.9;
      // Blood parrot cichlid: rounded/humped body, small beak-like mouth,
      // vivid orange-red -- distinct from every torpedo-bodied fish here.
      const bodyMat = new StandardMaterial(`${id}BodyMat`, scene);
      bodyMat.diffuseColor = new Color3(0.92, 0.35, 0.1);
      bodyMat.specularColor = new Color3(0.4, 0.25, 0.1);
      const body = MeshBuilder.CreateSphere(`${id}-body`, { diameterX: size * 0.95, diameterY: size * 0.85, diameterZ: size * 0.68, segments: 14 }, scene);
      body.material = bodyMat;
      body.parent = root;
      // Humped forehead.
      const hump = MeshBuilder.CreateSphere(`${id}-hump`, { diameter: size * 0.42, segments: 10 }, scene);
      hump.position = new Vector3(size * 0.32, size * 0.28, 0);
      hump.material = bodyMat;
      hump.parent = root;
      // Small beak-like mouth.
      const mouth = MeshBuilder.CreateSphere(`${id}-mouth`, { diameter: size * 0.2, segments: 8 }, scene);
      mouth.position = new Vector3(size * 0.5, -size * 0.05, 0);
      mouth.material = bodyMat;
      mouth.parent = root;
      const finMat = new StandardMaterial(`${id}FinMat`, scene);
      finMat.diffuseColor = new Color3(0.75, 0.2, 0.05);
      const tailPivot = createPivot(`${id}-tailPivot`);
      tailPivot.position = new Vector3(-size * 0.45, 0, 0);
      tailPivot.parent = root;
      const tail = MeshBuilder.CreateCylinder(`${id}-tail`, { height: size * 0.35, diameterTop: 0, diameterBottom: size * 0.55, tessellation: 3 }, scene);
      tail.rotation.x = Math.PI / 2;
      tail.position = new Vector3(-size * 0.18, 0, 0);
      tail.material = finMat;
      tail.parent = tailPivot;
      root.position.set(x, y, z);
      return { root, tailPivot };
    };

    const namedSpecies = [
      { build: buildDiscusFish, radiusX: 0.9, radiusZ: 0.6, speed: 0.22 },
      { build: buildBlackSharkFish, radiusX: 2.6, radiusZ: 1.1, speed: 0.45 },
      { build: buildParrotFish, radiusX: 1.1, radiusZ: 0.7, speed: 0.28 },
    ];
    const namedFishEntries = namedSpecies.map(({ build, radiusX, radiusZ, speed }, i) => {
      const id = `named-fish-${i}`;
      const centerX = (Math.random() - 0.5) * WORLD_W * 0.7;
      const centerZ = (Math.random() - 0.5) * WORLD_D * 0.5;
      const yBase = 1.2 + Math.random() * (WORLD_H - 2.4);
      const { root, tailPivot } = build(id, { x: centerX, z: centerZ, y: yBase });
      const entity = world.addEntity(new ExperienceSDK.Entity(id, { mesh: root }));
      return {
        entity, root, tailPivot, centerX, centerZ, yBase, radiusX, radiusZ,
        bobAmp: 0.12 + Math.random() * 0.1, bobFreq: 0.4 + Math.random() * 0.3,
        freqRatio: 1.2 + Math.random() * 0.3, speed,
        phase: Math.random() * Math.PI * 2, t: 0,
      };
    });

    // ---- Fish (organic wander swim), spread across the whole overlay -------------------------------------------------
    const fishPalette = [
      { body: [0.95, 0.42, 0.12], tail: [0.75, 0.28, 0.06] },
      { body: [0.98, 0.78, 0.15], tail: [0.8, 0.58, 0.08] },
      { body: [0.85, 0.18, 0.35], tail: [0.6, 0.1, 0.22] },
      { body: [0.2, 0.55, 0.85], tail: [0.12, 0.35, 0.65] },
      { body: [0.55, 0.25, 0.75], tail: [0.38, 0.15, 0.55] },
      { body: [0.15, 0.75, 0.65], tail: [0.08, 0.5, 0.45] },
      { body: [0.95, 0.55, 0.7], tail: [0.75, 0.35, 0.5] },
      { body: [0.9, 0.85, 0.2], tail: [0.7, 0.65, 0.1] },
      { body: [0.3, 0.35, 0.9], tail: [0.18, 0.2, 0.7] },
    ];
    const fishEntries = fishPalette.map((colors, i) => {
      const id = `fish-${i}`;
      const root = createPivot(id);
      const bodyMat = new StandardMaterial(`${id}BodyMat`, scene);
      bodyMat.diffuseColor = new Color3(...colors.body);
      bodyMat.specularColor = new Color3(0.3, 0.3, 0.3);
      const tailMat = new StandardMaterial(`${id}TailMat`, scene);
      tailMat.diffuseColor = new Color3(...colors.tail);

      const size = 0.34 + Math.random() * 0.2;
      const body = MeshBuilder.CreateSphere(`${id}-body`, { diameterX: size * 1.5, diameterY: size * 0.8, diameterZ: size * 0.7, segments: 10 }, scene);
      body.material = bodyMat;
      body.parent = root;

      const tailPivot = createPivot(`${id}-tailPivot`);
      tailPivot.position = new Vector3(-size * 0.7, 0, 0);
      tailPivot.parent = root;
      const tail = MeshBuilder.CreateCylinder(`${id}-tail`, { height: size * 0.55, diameterTop: 0, diameterBottom: size * 0.7, tessellation: 3 }, scene);
      tail.rotation.x = Math.PI / 2;
      tail.position = new Vector3(-size * 0.3, 0, 0);
      tail.material = tailMat;
      tail.parent = tailPivot;

      const dorsal = MeshBuilder.CreateCylinder(`${id}-dorsal`, { height: size * 0.35, diameterTop: 0, diameterBottom: size * 0.4, tessellation: 3 }, scene);
      dorsal.rotation.z = Math.PI / 2;
      dorsal.position = new Vector3(0, size * 0.45, 0);
      dorsal.material = tailMat;
      dorsal.parent = root;

      const finMat = tailMat;
      for (const side of [1, -1]) {
        const fin = MeshBuilder.CreateCylinder(`${id}-fin${side}`, { height: size * 0.3, diameterTop: 0, diameterBottom: size * 0.35, tessellation: 3 }, scene);
        fin.rotation.x = (Math.PI / 2) * side;
        fin.position = new Vector3(size * 0.05, -size * 0.15, side * size * 0.32);
        fin.material = finMat;
        fin.parent = root;
      }

      // Real bug found live (2026-09-16): the camera's auto-frame runs
      // synchronously at mount time, before SwimSystem's first update()
      // tick -- a pivot left at its createPivot() default (0,0,0) framed
      // the camera on a tight cluster at the origin instead of the real
      // swim spread, and the view zoomed in absurdly close to the seabed.
      // Fixed by placing each fish at its real starting position
      // immediately, not waiting for the first animation frame.
      const centerX = (Math.random() - 0.5) * WORLD_W * 0.85;
      const centerZ = (Math.random() - 0.5) * WORLD_D * 0.6;
      const yBase = 0.8 + Math.random() * (WORLD_H - 1.4);
      root.position.set(centerX, yBase, centerZ);

      const entity = world.addEntity(new ExperienceSDK.Entity(id, { mesh: root }));
      return {
        entity,
        root,
        tailPivot,
        centerX,
        centerZ,
        yBase,
        radiusX: 1.2 + Math.random() * 2.2,
        radiusZ: 0.7 + Math.random() * 1.3,
        bobAmp: 0.15 + Math.random() * 0.15,
        bobFreq: 0.6 + Math.random() * 0.5,
        freqRatio: 1.15 + Math.random() * 0.5,
        speed: 0.3 + Math.random() * 0.3,
        phase: Math.random() * Math.PI * 2,
        t: 0,
      };
    });
    const allFishEntries = [...fishEntries, ...namedFishEntries];

    // ---- Bubbles (continuously rising), spread across the whole width -------------------------------------------------
    const bubbleMat = new StandardMaterial("bubbleMat", scene);
    bubbleMat.diffuseColor = new Color3(0.85, 0.95, 1);
    bubbleMat.emissiveColor = new Color3(0.3, 0.4, 0.45);
    bubbleMat.alpha = 0.55;
    const bubbleEntries = Array.from({ length: 22 }, (_, i) => {
      const d = 0.05 + Math.random() * 0.09;
      const mesh = MeshBuilder.CreateSphere(`bubble-${i}`, { diameter: d, segments: 6 }, scene);
      mesh.material = bubbleMat;
      const baseX = (Math.random() - 0.5) * WORLD_W * 0.9;
      const baseZ = (Math.random() - 0.5) * WORLD_D * 0.7;
      const y0 = FLOOR_Y + Math.random() * WORLD_H;
      mesh.position = new Vector3(baseX, y0, baseZ);
      return { mesh, baseX, baseZ, speed: 0.5 + Math.random() * 0.6, wobblePhase: Math.random() * Math.PI * 2, y: y0 };
    });

    // ---- Custom lightweight systems (self-contained, not library modules -- purely local motion) -------------------------------------------------
    class SwimSystem extends ExperienceSDK.System {
      update(dt) {
        for (const f of allFishEntries) {
          f.t += dt * f.speed;
          const angle = f.phase + f.t;
          const x = f.centerX + Math.cos(angle) * f.radiusX;
          const z = f.centerZ + Math.sin(angle * f.freqRatio) * f.radiusZ;
          const y = f.yBase + Math.sin(f.t * f.bobFreq) * f.bobAmp;
          const dx = -Math.sin(angle) * f.radiusX;
          const dz = Math.cos(angle * f.freqRatio) * f.radiusZ * f.freqRatio;
          f.root.position.set(x, y, z);
          f.root.rotation.y = Math.atan2(dx, dz);
          f.tailPivot.rotation.y = Math.sin(f.t * 9) * 0.4;
        }
      }
    }
    world.installSystem("SwimSystem", new SwimSystem());

    class BubbleSystem extends ExperienceSDK.System {
      update(dt) {
        for (const b of bubbleEntries) {
          b.y += dt * b.speed;
          if (b.y > WORLD_H - 0.15) { b.y = FLOOR_Y + 0.1; b.wobblePhase = Math.random() * Math.PI * 2; }
          const wob = Math.sin(b.y * 3 + b.wobblePhase) * 0.08;
          b.mesh.position.set(b.baseX + wob, b.y, b.baseZ);
        }
      }
    }
    world.installSystem("BubbleSystem", new BubbleSystem());

    class SeaweedSystem extends ExperienceSDK.System {
      update(dt) {
        this._t = (this._t || 0) + dt;
        for (const s of seaweedEntries) s.node.rotation.z = Math.sin(this._t * s.speed + s.phase) * s.amp;
      }
    }
    world.installSystem("SeaweedSystem", new SeaweedSystem());

    // ---- Lighting + framing: frame only the tracked entities (fish +
    // chest), not the decorative wide sand plane, so the auto-fit reflects
    // the actual "content spread," not the seabed's deliberately-oversized
    // extent. paddingFactor is tight -- the whole point is to fill the
    // overlay, not leave a comfortable margin around a small huddle. -----
    const { definition: presetModule } = await ctx.loadModule("library/presets/overlay-scene");
    const overlayScene = presetModule.create(ctx);
    overlayScene.apply(world, { cameraController, paddingFactor: 1.25 });
    scene.activeCamera.beta = Math.PI / 2.3;

    ctx.registerCapability("getFishCount", () => allFishEntries.length);
    ctx.scheduler.setMode("animated");
    return world;
  }
}

window.__appmageEntryPointClass = AquariumEntryPoint;
