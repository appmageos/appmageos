// Entrypoint: "respiratory-system" -- MINIMAL version (2026-09-16),
// deliberately stripped of all procedural context (diaphragm, ribs,
// breathing pulse, airflow particles) to isolate one question: does the
// real HRA lung GLB render as a recognizable shape at all, with nothing
// else in the scene that could be mistaken for it or fight its scaling.
// The richer composed version (breathing/airflow/ribcage/diaphragm) is
// tracked as a follow-up once this core question is answered -- adding
// procedural richness back on top of unverified core rendering was the
// mistake the last several iterations made.
const ExperienceSDK = window.AppMageExperienceSDK;

class RespiratorySystemEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    const { MeshBuilder, StandardMaterial, Color3, Vector3 } = ctx.babylon;
    const world = new ExperienceSDK.World(ctx);

    const { definition: prefabsModule } = await ctx.loadModule("library/prefabs");
    const prefabs = prefabsModule.create(ctx);
    const { definition: cameraModule } = await ctx.loadModule("library/controllers/orbit-camera");
    const cameraController = cameraModule.create(ctx);
    cameraController.attach(ctx, ctx.scene.activeCamera);
    world.installSystem("OrbitCameraController", cameraController);

    const placeholderMat = new StandardMaterial("respTreePlaceholderMat", ctx.scene);
    placeholderMat.diffuseColor = new Color3(0.78, 0.45, 0.48);
    const placeholderMesh = MeshBuilder.CreateCapsule("respiratory-tree", { height: 2.6, radius: 0.75, tessellation: 20 }, ctx.scene);
    placeholderMesh.position = new Vector3(0, 1.3, 0);
    placeholderMesh.material = placeholderMat;
    const respiratoryTree = world.addEntity(new ExperienceSDK.Entity("respiratory-tree", { mesh: placeholderMesh }));

    // Real bug found live (2026-09-16): at the tight camera framing the
    // real (small) HRA model needs (radius ~2.0, computed from its own
    // actual bounding box), the visible frame is only ~3.2 world units
    // wide (2 * radius * tan(fov/2) * aspectRatio) -- a label authored at
    // width:3.4 (sized for the OLD, much larger placeholder capsule) is
    // WIDER than the entire visible frame at this distance, and its
    // position (y:3.4) sits INSIDE the model's own Y bounds (confirmed
    // live via getDiagnostics: hierarchyBounds Y range 2.73-3.9), so its
    // semi-opaque billboard background directly occludes the much
    // smaller (~1 unit) real model behind it. Shrunk and moved clear
    // above the model's own bounds instead of guessing a size that
    // happened to work for one specific placeholder's scale.
    const modelStatusLabel = prefabs.Label.instantiate(ctx, { id: "label-model-status", text: "Loading real anatomical model...", width: 1.6, height: 0.28, fontSize: 20, position: [0, 4.3, 0] });
    world.addEntity(modelStatusLabel);

    ctx.assets.requireModel("respiratory-tree", { type: "model", tags: ["lung", "respiratory"] }, respiratoryTree, { targetSize: 2.6 });
    ctx.events.addEventListener("assetStatusChanged", (e) => {
      if (e.detail.logicalId !== "respiratory-tree") return;
      if (e.detail.status === "ready") {
        const metadata = e.detail.resolvedRef?.metadata;
        modelStatusLabel.setText(`${metadata?.name || "Real anatomical model"}\n${metadata?.attribution || "unknown source"} -- ${metadata?.license || "unknown license"}`);
        cameraController.frameEntity(respiratoryTree, { paddingFactor: 2.4, durationSec: 0.6 });
      } else if (e.detail.status === "failed") {
        modelStatusLabel.setText(`Model unavailable (${e.detail.error?.code || "error"}) -- showing placeholder`);
      } else {
        modelStatusLabel.setText(`${e.detail.status}...`);
      }
    });
    ctx.registerCapability("getModelStatus", () => ctx.assets.get("respiratory-tree"));
    ctx.registerCapability("getDiagnostics", () => {
      const camera = ctx.scene.activeCamera;
      const mesh = respiratoryTree.mesh;
      let hierarchyBounds = null;
      if (typeof mesh.getHierarchyBoundingVectors === "function") {
        mesh.computeWorldMatrix(true);
        const b = mesh.getHierarchyBoundingVectors(true);
        hierarchyBounds = { min: [b.min.x, b.min.y, b.min.z], max: [b.max.x, b.max.y, b.max.z] };
      }
      const children = mesh.getChildMeshes ? mesh.getChildMeshes() : [];
      const childSample = children.slice(0, 5).map((c) => ({
        name: c.name,
        isEnabled: c.isEnabled?.(),
        isVisible: c.isVisible,
        visibility: c.visibility,
        hasVertexData: c.getTotalVertices?.() > 0,
        vertexCount: c.getTotalVertices?.(),
        hasMaterial: Boolean(c.material),
        materialClass: c.material?.getClassName?.(),
        materialMetallic: c.material?.metallic,
        materialRoughness: c.material?.roughness,
        materialBackFaceCulling: c.material?.backFaceCulling,
        materialAlpha: c.material?.alpha,
        boundingBoxWorld: c.getBoundingInfo ? (() => {
          const bi = c.getBoundingInfo();
          return { min: [bi.boundingBox.minimumWorld.x, bi.boundingBox.minimumWorld.y, bi.boundingBox.minimumWorld.z], max: [bi.boundingBox.maximumWorld.x, bi.boundingBox.maximumWorld.y, bi.boundingBox.maximumWorld.z] };
        })() : null,
      }));
      const label = modelStatusLabel.mesh;
      const camPos = camera?.position;
      return {
        cameraTarget: camera ? [camera.target.x, camera.target.y, camera.target.z] : null,
        cameraPosition: camPos ? [camPos.x, camPos.y, camPos.z] : null,
        cameraRadius: camera ? camera.radius : null,
        cameraAlpha: camera ? camera.alpha : null,
        cameraBeta: camera ? camera.beta : null,
        cameraMinZ: camera?.minZ,
        cameraMaxZ: camera?.maxZ,
        cameraFov: camera?.fov,
        engineHardwareScalingLevel: ctx.engine.getHardwareScalingLevel?.(),
        engineRenderWidth: ctx.engine.getRenderWidth?.(),
        engineRenderHeight: ctx.engine.getRenderHeight?.(),
        meshPosition: [mesh.position.x, mesh.position.y, mesh.position.z],
        meshScaling: [mesh.scaling.x, mesh.scaling.y, mesh.scaling.z],
        meshIsEnabled: mesh.isEnabled?.(),
        meshVisibility: mesh.visibility,
        meshHasMaterial: Boolean(mesh.material),
        meshVertexCount: mesh.getTotalVertices?.(),
        childCount: children.length,
        childSample,
        hierarchyBounds,
        labelPosition: [label.position.x, label.position.y, label.position.z],
        labelScaling: [label.scaling.x, label.scaling.y, label.scaling.z],
        labelAbsolutePosition: (() => { label.computeWorldMatrix(true); const p = label.getAbsolutePosition(); return [p.x, p.y, p.z]; })(),
      };
    });

    const labelTitle = prefabs.Label.instantiate(ctx, { id: "label-title", text: "Respiratory System", width: 3, height: 0.6, fontSize: 42, position: [0, 4.4, 0] });
    world.addEntity(labelTitle);

    ctx.registerCapability("setLabelsVisible", (visible) => {
      for (const label of [labelTitle, modelStatusLabel]) label.mesh.setEnabled(Boolean(visible));
      return { visible: Boolean(visible) };
    });

    const { definition: presetModule } = await ctx.loadModule("library/presets/overlay-scene");
    const overlayScene = presetModule.create(ctx);
    overlayScene.apply(world, { cameraController, paddingFactor: 1.8 });

    ctx.scheduler.setMode("animated"); // the camera re-frame transition (durationSec:0.6) needs continuous frames to actually complete
    return world;
  }
}

window.__appmageEntryPointClass = RespiratorySystemEntryPoint;
