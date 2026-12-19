// Default Experience Project -- solar-system entrypoint. Project content
// proving the SDK (spec §45), not part of the SDK itself. focusOn/setSimSpeed/
// addMoon are registered as generic capabilities (ctx.registerCapability),
// reached through runtime.invoke -- NOT bespoke Runtime Bridge operations.
// Orbital motion is delegated to the reloadable "library/systems/orbital" module
// (OrbitSystem), not implemented inline -- this is the hot-reload target.
//
// Revised 2026-09-16 (real-asset pass): camera focus/framing now reuses
// library/controllers/orbit-camera instead of a hand-rolled lerp (the
// exact duplication AGENT.md's Rule 1 warns against -- this file used to
// have its own copy of the same transition logic that controller already
// provides generically). Two planets use real, honestly-matched textures
// via library/prefabs's Planet prefab (Mercury: a real lunar/cratered
// surface photo; Mars: a real burned/reddish ground photo) -- searched
// first per AGENT.md's asset workflow, confirmed live that no purpose-
// built planet or sun textures exist in the current catalog (NASA 3D
// Resources is spacecraft hardware, not planetary bodies; Poly Haven/
// ambientCG have no "Mars"/"Jupiter"/"sun" entries at all) -- so the gas
// giants, Venus, Earth, and the sun keep tasteful procedural color
// instead of a fabricated or mismatched texture.
const ExperienceSDK = window.AppMageExperienceSDK;

class SolarSystemEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    const { MeshBuilder, StandardMaterial, HemisphericLight, Color3, Color4, PointLight, Vector3, DynamicTexture, GlowLayer } = ctx.babylon;
    ctx.state.set("simSpeed", 1);

    const world = new ExperienceSDK.World(ctx);

    const { definition: prefabsModule } = await ctx.loadModule("library/prefabs");
    const prefabs = prefabsModule.create(ctx);
    const { definition: cameraModule } = await ctx.loadModule("library/controllers/orbit-camera");
    const cameraController = cameraModule.create(ctx);
    cameraController.attach(ctx, ctx.scene.activeCamera);
    world.installSystem("OrbitCameraController", cameraController);

    const { definition: orbitalModule } = await ctx.loadModule("library/systems/orbital");
    const orbitSystem = orbitalModule.create(ctx);
    world.installSystem("OrbitSystem", orbitSystem);
    orbitSystem.initialize();
    orbitSystem.start();
    ctx.registerReloadableSystem("library/systems/orbital", "OrbitSystem");

    // Space is dark -- a dim ambient (so a planet's unlit side isn't pure
    // black) plus the sun's own point light, not the overlay-scene preset
    // (that preset always clears to fully transparent, which is right for
    // an overlay decoration but would make a BOUNDED window's "space"
    // background show whatever is behind it instead of black -- so this
    // sets clearColor itself, conditioned on the real surface mode,
    // rather than taking on the preset's overlay-only assumption
    // unconditionally).
    if (ctx.isOverlay && ctx.scene.clearColor && Color4) ctx.scene.clearColor = new Color4(0, 0, 0, 0);
    new HemisphericLight("ambient", new Vector3(0, 1, 0), ctx.scene).intensity = 0.15;
    new PointLight("sunLight", Vector3.Zero(), ctx.scene).intensity = 1.4;

    const sunMesh = MeshBuilder.CreateSphere("sun", { diameter: 2 }, ctx.scene);
    const sunMat = new StandardMaterial("sunMat", ctx.scene);
    sunMat.emissiveColor = new Color3(1, 0.8, 0.2);
    sunMesh.material = sunMat;
    // Orbital periods are the real ratios (days, NASA planetary fact sheet); 1 Earth year plays in
    // EARTH_YEAR_SECONDS of wall-clock time at simSpeed 1. Distances and body sizes are NOT to scale.
    const EARTH_YEAR_SECONDS = 20;
    const PERIOD_DAYS = { mercury: 87.969, venus: 224.701, earth: 365.256, mars: 686.98, jupiter: 4332.59, saturn: 10759.22 };
    const realSpeed = (id) => (2 * Math.PI) / (EARTH_YEAR_SECONDS * (PERIOD_DAYS[id] / 365.256));
    const SIZE_BOOST = 1.6; // bodies are enlarged for legibility (part of the 'not to scale' note)
    const SCALE_NOTE = "distances and sizes are not to scale; orbital periods are real ratios (1 Earth year = 20 s)";
    world.addEntity(new ExperienceSDK.Entity("sun", { mesh: sunMesh })).setFidelity("illustrative", SCALE_NOTE);

    const planetDefs = [
      // Mercury: real, honestly-matched texture (a genuinely cratered/
      // lunar-style surface reads correctly for airless, rocky Mercury,
      // not just recolored for variety's sake).
      { id: "mercury", radius: 3, size: 0.3, speed: 1.2, color: [0.6, 0.6, 0.6] },
      { id: "venus", radius: 4, size: 0.45, speed: 0.9, color: [0.9, 0.7, 0.3] },
      { id: "earth", radius: 5.5, size: 0.5, speed: 0.7, color: [0.2, 0.5, 1] },
      // Mars: real reddish/burned ground texture -- a legitimate visual
      // match for Mars's real iron-oxide surface color, not a stretch.
      { id: "mars", radius: 7, size: 0.35, speed: 0.5, color: [0.8, 0.3, 0.2] },
      { id: "jupiter", radius: 9.5, size: 1.1, speed: 0.25, color: [0.8, 0.6, 0.4] },
      { id: "saturn", radius: 12, size: 0.9, speed: 0.18, color: [0.9, 0.8, 0.5] },
    ];

    for (const def of planetDefs) {
      const planet = prefabs.Planet.instantiate(ctx, { id: def.id, radius: (def.size * SIZE_BOOST) / 2, color: def.color, textureText: def.textureText, position: [def.radius, 0, 0] });
      world.addEntity(planet).setFidelity("illustrative", SCALE_NOTE);
      orbitSystem.registerOrbit(def.id, { radius: def.radius, speed: realSpeed(def.id) });
    }

    // Saturn's rings -- a simple flattened torus, purely procedural (no
    // real "planetary ring" asset exists anywhere in the catalog either,
    // and this is a thin enough shape that a texture wouldn't read at
    // this scale anyway).
    const ringMat = new StandardMaterial("saturnRingMat", ctx.scene);
    ringMat.diffuseColor = new Color3(0.85, 0.8, 0.65);
    ringMat.alpha = 0.7;
    const saturnMesh = world.getEntity("saturn").mesh;
    const ring = MeshBuilder.CreateTorus("saturnRing", { diameter: 3.6, thickness: 0.9, tessellation: 64 }, ctx.scene);
    ring.scaling.y = 0.03; // flatten the torus into a thin annulus (a ring disc with a gap)
    ring.rotation.x = 0.47; ring.rotation.z = 0.2; // ~27 degree axial tilt, like Saturn
    ring.isPickable = false;
    ring.material = ringMat;
    ring.parent = saturnMesh;

    let moonCount = 0;

    ctx.registerCapability("focusOn", (entityId, radius = 3) => {
      const entity = world.getEntity(entityId);
      if (!entity) return { ok: false, reason: "entity_not_found" };
      return cameraController.focus(entity, radius, 0.8);
    });

    // Same fix as the initial framing below: the true worst-case extent
    // for an orbiting system is its maximum orbit radius, not a snapshot
    // of wherever planets happen to be right now.
    ctx.registerCapability("frameWholeSystem", () => {
      this._follow = null;
      const maxOrbitRadius = Math.max(...planetDefs.map((d) => d.radius));
      return cameraController.focus({ mesh: { position: Vector3.Zero() } }, maxOrbitRadius * 1.9, 0.8);
    });

    ctx.registerCapability("setSimSpeed", (value) => {
      ctx.state.set("simSpeed", Number(value));
      return { ok: true, simSpeed: Number(value) };
    });

    ctx.registerCapability("addMoon", (planetId) => {
      const planet = world.getEntity(planetId);
      if (!planet) return { ok: false, reason: "entity_not_found" };
      moonCount += 1;
      const moonId = `${planetId}-moon-${moonCount}`;
      const moonMesh = MeshBuilder.CreateSphere(moonId, { diameter: 0.15 }, ctx.scene);
      const moonMat = new StandardMaterial(`${moonId}Mat`, ctx.scene);
      moonMat.diffuseColor = new Color3(0.8, 0.8, 0.8);
      moonMesh.material = moonMat;
      moonMesh.parent = planet.mesh;
      world.addEntity(new ExperienceSDK.Entity(moonId, { mesh: moonMesh })).setFidelity("illustrative", SCALE_NOTE);
      orbitSystem.registerOrbit(moonId, { radius: 0.8 + moonCount * 0.3, speed: 2 + moonCount });
      ctx.scheduler.invalidate();
      return { ok: true, entityId: moonId };
    });

    ctx.registerCapability("getCameraDiagnostics", () => {
      const camera = ctx.scene.activeCamera;
      return {
        cameraClassName: camera?.getClassName?.(),
        targetType: typeof camera.target, targetIsNull: camera.target === null, targetIsUndef: camera.target === undefined, targetStr: String(camera.target),
        targetKeys: camera.target ? Object.keys(camera.target) : null,
        radius: camera.radius, alpha: camera.alpha, beta: camera.beta,
        minZ: camera.minZ, maxZ: camera.maxZ, fov: camera.fov,
        positionStr: String(camera.position),
        clearColor: ctx.scene.clearColor ? [ctx.scene.clearColor.r, ctx.scene.clearColor.g, ctx.scene.clearColor.b, ctx.scene.clearColor.a] : null,
        activeCameraExists: Boolean(camera),
        meshCount: ctx.scene.meshes.length,
        sunEnabled: world.getEntity("sun")?.mesh?.isEnabled?.(),
        sunVisibility: world.getEntity("sun")?.mesh?.visibility,
      };
    });
    // Real bug found live (2026-09-16), corrected orientation: every
    // planet starts collinear (same ray from the sun, per planetDefs'
    // initial [radius,0,0] placement), all orbiting flat in the XZ
    // plane. The default camera angle (alpha=PI/3, beta=PI/2.8, set once
    // at engine init and never touched by frameWorldBounds, which only
    // adjusts target/radius, never alpha/beta) views that flat orbital
    // plane almost edge-on -- every orbit visually collapses onto nearly
    // the same line on screen instead of reading as the familiar
    // concentric-rings "solar system diagram" look. A steep, mostly
    // overhead angle (beta close to 0, looking down the Y axis) is the
    // correct orientation for a flat orbital-plane scene. frameWorldBounds's
    // own radius/target math is purely geometric (never reads alpha/beta),
    // so this could run either before or after it -- set here just to keep
    // "final camera setup" together in one place.
    ctx.scene.activeCamera.beta = Math.PI / 5;
    // Real bug found live (2026-09-16): frameWorldBounds() computes its
    // bounding box from CURRENT mesh positions -- correct for a static
    // scene, wrong for an orbiting one. At mount time every planet sits
    // on the same ray (Z=0, only X varies -- a degenerate, near-zero-
    // depth "line"), so the computed radius only ever accounted for that
    // instant, not the full circle each planet sweeps through as it
    // orbits. Within seconds, planets rotate to positions well outside a
    // frame sized for their t=0 line-up (confirmed live: Earth/Jupiter/
    // Saturn drifted out of frame while still well within their own real
    // orbits). The correct fix for an orbiting system isn't a bounding-
    // box snapshot -- it's framing on the actual maximum orbit radius
    // (the true worst-case extent, in every direction, for all time),
    // computed directly from the same planetDefs the orbits themselves
    // were registered from.
    const maxOrbitRadius = Math.max(...planetDefs.map((d) => d.radius));
    const camera = ctx.scene.activeCamera;
    camera.target = Vector3.Zero();
    camera.radius = maxOrbitRadius * 1.9;
    ctx.registerCapability("getFrameResult", () => ({ ok: true, center: [0, 0, 0], radius: camera.radius }));

    // ---------------------------------------------------------------------------------------------
    // Presentation layer (2026-10-04): starfield, glowing textured sun, textured planets, orbit
    // paths, labels, and click-to-focus with a facts panel. The textures are procedural stand-ins
    // (illustrative); a real texture that the Planet prefab downloads replaces them automatically.
    // The facts shown in the panel are real data (NASA planetary fact sheet / JPL).
    // ---------------------------------------------------------------------------------------------
    const tex = (await ctx.loadModule("library/procedural-textures")).definition.create(ctx);

    // Black space, soft glow on emissive bodies.
    if (!ctx.isOverlay && Color4) ctx.scene.clearColor = new Color4(0, 0, 0, 1);
    if (GlowLayer) { const glow = new GlowLayer("solarGlow", ctx.scene); glow.intensity = 0.45; }
    ctx.scene.activeCamera.maxZ = 4000;

    // Starfield dome: 2400 stars of varied brightness plus a faint milky band.
    if (!ctx.isOverlay) {
      const starTex = tex.starfield();
      const dome = MeshBuilder.CreateSphere("starfield", { diameter: 3000, segments: 24 }, ctx.scene);
      const domeMat = new StandardMaterial("starfieldMat", ctx.scene);
      domeMat.backFaceCulling = false; domeMat.disableLighting = true;
      domeMat.diffuseColor = new Color3(0, 0, 0); domeMat.specularColor = new Color3(0, 0, 0);
      domeMat.emissiveTexture = starTex;
      dome.material = domeMat; dome.isPickable = false; dome.infiniteDistance = true;
    }

    // Textured sun + planets.
    sunMat.diffuseColor = new Color3(0, 0, 0); sunMat.emissiveColor = new Color3(0.85, 0.7, 0.5);
    sunMat.emissiveTexture = tex.planet("sun");
    for (const def of planetDefs) {
      const mat = world.getEntity(def.id).mesh.material;
      if (!mat) continue;
      mat.diffuseColor = new Color3(1, 1, 1);
      mat.specularColor = def.id === "earth" ? new Color3(0.35, 0.35, 0.4) : new Color3(0.04, 0.04, 0.04);
      mat.diffuseTexture = tex.planet(def.id);
    }

    // Orbit paths.
    const orbitLineColor = new Color3(0.42, 0.5, 0.72);
    for (const def of planetDefs) {
      const pts = []; for (let i = 0; i <= 160; i++) { const a = (i / 160) * Math.PI * 2; pts.push(new Vector3(Math.cos(a) * def.radius, 0, Math.sin(a) * def.radius)); }
      const line = MeshBuilder.CreateLines(`${def.id}-orbit`, { points: pts }, ctx.scene);
      line.color = orbitLineColor; line.alpha = 0.35; line.isPickable = false;
    }

    // Facts (real data: NASA planetary fact sheet / JPL). Shown in the panel, never invented.
    const FACTS = {
      sun: { name: "Sun", rows: [["Type", "G-type star"], ["Diameter", "1,392,700 km"], ["Share of system mass", "99.86 %"], ["Surface temperature", "5,500 °C"]] },
      mercury: { name: "Mercury", rows: [["Diameter", "4,879 km"], ["Mean distance from Sun", "57.9 million km"], ["Year", "88 days"], ["Moons", "0"]] },
      venus: { name: "Venus", rows: [["Diameter", "12,104 km"], ["Mean distance from Sun", "108.2 million km"], ["Year", "224.7 days"], ["Moons", "0"]] },
      earth: { name: "Earth", rows: [["Diameter", "12,756 km"], ["Mean distance from Sun", "149.6 million km"], ["Year", "365.25 days"], ["Moons", "1"]] },
      mars: { name: "Mars", rows: [["Diameter", "6,792 km"], ["Mean distance from Sun", "227.9 million km"], ["Year", "687 days"], ["Moons", "2"]] },
      jupiter: { name: "Jupiter", rows: [["Diameter", "142,984 km"], ["Mean distance from Sun", "778.5 million km"], ["Year", "11.86 Earth years"], ["Moons", "90+"]] },
      saturn: { name: "Saturn", rows: [["Diameter", "120,536 km"], ["Mean distance from Sun", "1,434 million km"], ["Year", "29.46 Earth years"], ["Moons", "140+"]] },
    };

    // Labels that follow their body.
    const labelled = [["sun", 2.3], ...planetDefs.map((d) => [d.id, (d.size * SIZE_BOOST) / 2 + 0.7])];
    const labels = labelled.map(([id, lift]) => {
      const entity = prefabs.Label.instantiate(ctx, { id: `label-${id}`, text: FACTS[id].name, width: 2.6, height: 0.65, fontSize: 64, background: "rgba(0,0,0,0)" });
      entity.mesh.isPickable = false;
      return { entity, id, lift };
    });
    const interaction = (await ctx.loadModule("library/interaction")).definition.create(ctx);
    const simSpeedNow = () => Number(ctx.state.get("simSpeed") ?? 1);
    this._beforeRender = () => {
      const dt = ctx.scene.getEngine().getDeltaTime() / 1000;
      for (const { entity, id, lift } of labels) {
        const body = world.getEntity(id).mesh;
        const p = body.getAbsolutePosition();
        entity.mesh.position.set(p.x, p.y + lift, p.z);
        // keep labels a constant on-screen size whatever the zoom
        const dist = Vector3.Distance(ctx.scene.activeCamera.position, entity.mesh.position);
        entity.mesh.scaling.setAll(Math.min(1.6, Math.max(0.12, dist / 24)));
      }
      if (this._follow && performance.now() > this._followAfter) {
        const cam = ctx.scene.activeCamera, p = this._follow.mesh.getAbsolutePosition();
        cam.setTarget(Vector3.Lerp(cam.target, p, Math.min(1, dt * 8)));
      }
      for (const def of planetDefs) world.getEntity(def.id).mesh.rotation.y += dt * simSpeedNow() * (def.id === "jupiter" || def.id === "saturn" ? 1.4 : 0.5);
    };
    ctx.scene.registerBeforeRender(this._beforeRender);

    // Facts panel + body chips + speed control (not in overlay mode: it would break click-through).
    let selectBody = () => ({ ok: false });
    const overview = () => {
      this._follow = null;
      const maxR = Math.max(...planetDefs.map((d) => d.radius));
      return cameraController.focus({ mesh: { position: Vector3.Zero() } }, maxR * 1.9, 0.8);
    };
    ctx.registerCapability("overview", overview);
    if (!ctx.isOverlay) {
      const panel = document.createElement("div");
      panel.id = "solar-panel";
      panel.style.cssText = "position:fixed;left:14px;top:14px;width:250px;padding:12px 14px;border-radius:14px;background:rgba(10,14,28,.62);backdrop-filter:blur(10px);border:1px solid rgba(160,185,255,.25);color:#e8eeff;font:13px/1.45 system-ui,sans-serif;z-index:2147483000;user-select:none";
      const chip = "border:0;border-radius:999px;padding:3px 9px;margin:2px 2px 0 0;background:rgba(120,150,255,.18);color:#dfe8ff;cursor:pointer;font:12px system-ui";
      panel.innerHTML = `<div id="sp-title" style="font:600 16px system-ui;margin-bottom:6px">Solar System</div>
        <div id="sp-rows" style="min-height:92px;opacity:.95">Pick a body to see its real facts.</div>
        <div style="margin-top:8px"><button data-overview="1" style="${chip};background:rgba(255,210,120,.25)">Overview</button> ${["sun", ...planetDefs.map((d) => d.id)].map((id) => `<button data-body="${id}" style="${chip}">${FACTS[id].name}</button>`).join("")}</div>
        <div style="margin-top:8px">Speed: ${[["Pause", 0], ["1×", 1], ["5×", 5], ["20×", 20]].map(([l, v]) => `<button data-speed="${v}" style="${chip}">${l}</button>`).join("")}</div>
        <div style="margin-top:8px;font-size:11px;opacity:.65">1 Earth year = 20 s at 1×. Orbital periods are real; distances and sizes are not to scale. Facts: NASA/JPL.</div>`;
      document.body.appendChild(panel);
      this._panel = panel;
      selectBody = (id) => {
        const f = FACTS[id]; if (!f) return { ok: false, reason: "unknown_body" };
        panel.querySelector("#sp-title").textContent = f.name;
        panel.querySelector("#sp-rows").innerHTML = f.rows.map(([k, v]) => `<div style="display:flex;justify-content:space-between;gap:10px"><span style="opacity:.7">${k}</span><b style="font-weight:600">${v}</b></div>`).join("");
        ctx.state.set("selected", id);
        const entity = world.getEntity(id);
        this._follow = entity; this._followAfter = performance.now() + 900; // after the focus transition settles, keep tracking the moving body
        cameraController.focus(entity, id === "sun" ? 6 : Math.max(2, (planetDefs.find((d) => d.id === id)?.size || 1) * 4), 0.8);
        return { ok: true, selected: id };
      };
      panel.addEventListener("click", (e) => {
        const b = e.target.closest("button"); if (!b) return;
        if (b.dataset.overview) overview();
        if (b.dataset.body) selectBody(b.dataset.body);
        if (b.dataset.speed !== undefined) ctx.state.set("simSpeed", Number(b.dataset.speed));
      });
    }
    for (const id of ["sun", ...planetDefs.map((d) => d.id)]) interaction.makeSelectable(world.getEntity(id), { onSelect: () => selectBody(id) });
    ctx.registerCapability("selectBody", (id) => selectBody(id));
    ctx.scheduler.setMode("animated");
    return world;
  }

  async unmount(ctx) {
    if (this._beforeRender) ctx?.scene?.unregisterBeforeRender?.(this._beforeRender);
    this._panel?.remove();
    this._panel = null;
  }
}

window.__appmageEntryPointClass = SolarSystemEntryPoint;
