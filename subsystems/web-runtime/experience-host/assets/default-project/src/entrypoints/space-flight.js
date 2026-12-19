// Space flight -- turn the desktop into space and fly a starfighter.
//
// Intended launch: surfaceMode "bounded", then invoke the "setSurfaceMode" capability with "fullscreen" so
// space replaces the whole desktop (a session launched directly with surfaceMode "fullscreen" is not
// natively fullscreen today). Esc toggles fullscreen <-> window (live, no restart).
//
// Controls: W/S throttle, A/D turn, Up/Down pitch, Shift afterburner, Space fire, Esc windowed/fullscreen.
// The ship is a real CC0 model (Kenney Space Kit, found via the Asset Engine) with a procedural stand-in
// until it arrives (or if offline). Asteroids, planet, dust and stars are procedural and labelled
// illustrative. Attribution is shown automatically by the runtime.
const ExperienceSDK = window.AppMageExperienceSDK;

class SpaceFlightEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    const { MeshBuilder, StandardMaterial, HemisphericLight, PointLight, Color3, Color4, Vector3, TransformNode, GlowLayer } = ctx.babylon;
    const world = new ExperienceSDK.World(ctx);
    const scene = ctx.scene;
    const rnd = (() => { let s = 20261004; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; })();

    const tex = (await ctx.loadModule("library/procedural-textures")).definition.create(ctx);

    // ---- look: black space, glow, light --------------------------------------------------------
    const overlay = !!ctx.isOverlay; // overlay: ship + space debris float over the REAL desktop (transparent, no sky dome)
    scene.clearColor = new Color4(0, 0, 0, overlay ? 0 : 1);
    new GlowLayer("flightGlow", scene).intensity = 0.8;
    new HemisphericLight("ambient", new Vector3(0, 1, 0), scene).intensity = 0.35;
    const SUN_DIR = new Vector3(0.5, 0.25, 0.8).normalize();
    new PointLight("sunLight", SUN_DIR.scale(4000), scene).intensity = 1.6;

    const dome = MeshBuilder.CreateSphere("starfield", { diameter: 6000, segments: 24 }, scene);
    const domeMat = new StandardMaterial("starfieldMat", scene);
    domeMat.backFaceCulling = false; domeMat.disableLighting = true;
    domeMat.diffuseColor = Color3.Black(); domeMat.specularColor = Color3.Black();
    domeMat.emissiveTexture = tex.starfield({ seed: 77, stars: 3200 });
    dome.material = domeMat; dome.isPickable = false; dome.infiniteDistance = true;
    dome.setEnabled(!overlay);

    // ---- scenery (all illustrative) -------------------------------------------------------------
    const scenery = new TransformNode("scenery", scene); // static root (stays at the origin)
    const backdrop = new TransformNode("backdrop", scene); // distant bodies; follows the ship with slight parallax
    backdrop.parent = scenery;
    const sceneryEntity = world.addEntity(new ExperienceSDK.Entity("scenery", { mesh: scenery }));
    const mat = (name, tx, spec = 0.04) => { const m = new StandardMaterial(name, scene); m.diffuseColor = Color3.White(); m.specularColor = new Color3(spec, spec, spec); if (tx) m.diffuseTexture = tx; return m; };

    const planet = MeshBuilder.CreateSphere("planet", { diameter: 900, segments: 48 }, scene);
    planet.material = mat("planetMat", tex.planet("earth", 2048, 1024), 0.25);
    planet.position.set(-720, -150, 1000); planet.parent = backdrop; planet.isPickable = false;

    const gas = MeshBuilder.CreateSphere("gasGiant", { diameter: 520, segments: 40 }, scene);
    gas.material = mat("gasMat", tex.planet("jupiter", 2048, 1024));
    gas.position.set(1500, 300, -1200); gas.parent = backdrop; gas.isPickable = false;
    const gasRing = MeshBuilder.CreateTorus("gasRing", { diameter: 1000, thickness: 260, tessellation: 96 }, scene);
    gasRing.scaling.y = 0.012; gasRing.rotation.x = 0.35; gasRing.position.copyFrom(gas.position); gasRing.parent = backdrop;
    const ringMat = new StandardMaterial("gasRingMat", scene);
    ringMat.diffuseColor = new Color3(0.85, 0.78, 0.6); ringMat.alpha = 0.75; ringMat.specularColor = Color3.Black();
    gasRing.material = ringMat; gasRing.isPickable = false;

    const sun = MeshBuilder.CreateSphere("sun", { diameter: 420 }, scene);
    const sunMat = new StandardMaterial("sunMat", scene);
    sunMat.diffuseColor = Color3.Black(); sunMat.emissiveTexture = tex.planet("sun"); sunMat.emissiveColor = new Color3(0.9, 0.75, 0.55);
    sun.material = sunMat; sun.position.copyFrom(SUN_DIR.scale(3500)); sun.parent = backdrop; sun.isPickable = false;

    // Asteroid field: a ring of rocks around the origin that wraps around the ship.
    const ROCKS = 90, FIELD = 450;
    const rockMat = mat("rockMat", null); rockMat.diffuseColor = new Color3(0.42, 0.38, 0.34);
    const rocks = [];
    for (let i = 0; i < ROCKS; i++) {
      const m = MeshBuilder.CreateSphere(`rock${i}`, { diameter: 1, segments: 6 }, scene);
      const r = 3 + rnd() * rnd() * 22;
      m.scaling.set(r * (0.7 + rnd() * 0.6), r * (0.6 + rnd() * 0.6), r * (0.7 + rnd() * 0.6));
      m.rotation.set(rnd() * 6, rnd() * 6, rnd() * 6);
      m.position.set((rnd() - 0.5) * 2 * FIELD, (rnd() - 0.5) * FIELD * 0.8, (rnd() - 0.5) * 2 * FIELD + 120);
      m.material = rockMat; m.parent = scenery; m.isPickable = false;
      rocks.push({ mesh: m, radius: r * 0.9, spin: new Vector3((rnd() - 0.5) * 0.4, (rnd() - 0.5) * 0.4, 0) });
    }
    // Space dust: tiny streaks that give a sense of speed.
    const DUST = 160, DUST_R = 140;
    const dustMat = new StandardMaterial("dustMat", scene);
    dustMat.disableLighting = true; dustMat.emissiveColor = new Color3(0.8, 0.9, 1); dustMat.alpha = 0.7;
    const dust = [];
    for (let i = 0; i < DUST; i++) {
      const m = MeshBuilder.CreateBox(`dust${i}`, { width: 0.06, height: 0.06, depth: 1 }, scene);
      m.material = dustMat; m.isPickable = false;
      dust.push({ mesh: m, off: new Vector3((rnd() - 0.5) * 2 * DUST_R, (rnd() - 0.5) * 2 * DUST_R, (rnd() - 0.5) * 2 * DUST_R) });
    }
    sceneryEntity.setFidelity("illustrative", "planets, asteroids, dust and stars are procedural stand-ins, not real positions or scale");

    // Star Destroyer (procedural wedge) looming in the distance -- Rogue Squadron needs one.
    const destroyerMat = mat("destroyerMat", null, 0.35); destroyerMat.diffuseColor = new Color3(0.5, 0.52, 0.56);
    const hull = MeshBuilder.CreateCylinder("destroyerHull", { height: 26, diameter: 520, tessellation: 3 }, scene);
    hull.scaling.set(0.42, 1, 1); hull.rotation.y = Math.PI / 6 + Math.PI; hull.position.set(900, 220, 2500); hull.material = destroyerMat; hull.parent = backdrop; hull.isPickable = false;
    const tower = MeshBuilder.CreateBox("destroyerTower", { width: 30, height: 22, depth: 54 }, scene);
    tower.position.set(900, 244, 2640); tower.material = destroyerMat; tower.parent = backdrop; tower.isPickable = false;
    const engineGlow = new StandardMaterial("destroyerGlow", scene); engineGlow.disableLighting = true; engineGlow.emissiveColor = new Color3(0.4, 0.7, 1);
    for (const dx of [-60, 0, 60]) { const e = MeshBuilder.CreateSphere(`destroyerEngine${dx}`, { diameter: 22 }, scene); e.position.set(900 + dx, 220, 2790); e.material = engineGlow; e.parent = backdrop; e.isPickable = false; }

    // Enemy fighters (TIE-style, procedural): they circle an attack station around you, shoot back, and respawn.
    const tieMat = mat("tieMat", null, 0.4); tieMat.diffuseColor = new Color3(0.3, 0.32, 0.36);
    const tieEyeMat = new StandardMaterial("tieEyeMat", scene); tieEyeMat.disableLighting = true; tieEyeMat.emissiveColor = new Color3(0.4, 0.8, 1);
    const makeTie = (i) => {
      const root = new TransformNode(`tie${i}`, scene);
      const part = (m) => { m.parent = root; m.isPickable = false; return m; };
      part(MeshBuilder.CreateSphere(`tieCock${i}`, { diameter: 1.8, segments: 8 }, scene)).material = tieMat;
      const eye = part(MeshBuilder.CreateSphere(`tieEye${i}`, { diameter: 0.7, segments: 6 }, scene)); eye.position.z = 0.8; eye.material = tieEyeMat;
      for (const side of [-1, 1]) {
        const wing = part(MeshBuilder.CreateCylinder(`tieWing${i}${side}`, { height: 0.25, diameter: 5, tessellation: 6 }, scene));
        wing.rotation.z = Math.PI / 2; wing.position.x = side * 2.4; wing.material = tieMat;
        const pylon = part(MeshBuilder.CreateCylinder(`tiePylon${i}${side}`, { height: 1.4, diameter: 0.35 }, scene));
        pylon.rotation.z = Math.PI / 2; pylon.position.x = side * 1.0; pylon.material = tieMat;
      }
      root.scaling.setAll(1.15);
      return root;
    };
    const enemies = [];
    for (let i = 0; i < 7; i++) {
      const mesh = makeTie(i); mesh.parent = scenery;
      enemies.push({ mesh, pos: new Vector3((rnd() - 0.5) * 500, (rnd() - 0.5) * 200, 250 + rnd() * 400), vel: new Vector3(0, 0, 60), hp: 2, phase: rnd() * 6.28, speed: 55 + rnd() * 25, cool: 1 + rnd() * 2, deadUntil: 0 });
    }
    const boltMat = new StandardMaterial("enemyBoltMat", scene); boltMat.disableLighting = true; boltMat.emissiveColor = new Color3(1, 0.15, 0.1);
    const bolts = [];

    // ---- the ship -----------------------------------------------------------------------------
    const shipRoot = new TransformNode("shipRoot", scene);
    const body = MeshBuilder.CreateCylinder("shipBody", { height: 4, diameterTop: 0, diameterBottom: 1.2, tessellation: 8 }, scene);
    body.rotation.x = Math.PI / 2; body.parent = shipRoot;
    const wing = MeshBuilder.CreateBox("shipWing", { width: 4.5, height: 0.12, depth: 1.4 }, scene); wing.position.z = -1; wing.parent = shipRoot;
    const hullMat = mat("hullMat", null, 0.3); hullMat.diffuseColor = new Color3(0.7, 0.72, 0.78);
    body.material = hullMat; wing.material = hullMat;
    const ship = world.addEntity(new ExperienceSDK.Entity("ship", { mesh: shipRoot }));
    ship.setFidelity("illustrative", "stand-in ship until the real model loads");
    // A real, individually-resolvable CC0 ship via the Asset Engine; swaps in when ready (never blocks mount).
    ctx.assets.requireModel("ship-model", { type: "model", text: "starfighter" }, ship, { targetSize: 7 });

    // Real models rarely have their pivot at the geometric centre; re-centre once it arrives so the ship
    // sits where the crosshair expects and banks about its own middle.
    ctx.events.addEventListener("assetStatusChanged", (e) => {
      if (e.detail.logicalId !== "ship-model" || e.detail.status !== "ready") return;
      const wrapper = ship.mesh;
      wrapper.computeWorldMatrix(true);
      const { min, max } = wrapper.getHierarchyBoundingVectors(true);
      const centre = min.add(max).scale(0.5), delta = centre.subtract(wrapper.getAbsolutePosition());
      const local = Vector3.TransformNormal(delta, wrapper.getWorldMatrix().clone().invert()); // world offset -> wrapper-local (handles scale flips)
      wrapper._recentred = true;
      for (const child of wrapper.getChildren()) {
        if (child.position) child.position.subtractInPlace(local);
      }
    });

    // Engine flames: two emissive cones behind the ship, longer with throttle and afterburner.
    const flameMat = new StandardMaterial("flameMat", scene);
    flameMat.disableLighting = true; flameMat.emissiveColor = new Color3(0.35, 0.75, 1); flameMat.alpha = 0.85;
    const flames = [-1, 1].map((side) => {
      const m = MeshBuilder.CreateCylinder(`flame${side}`, { height: 1, diameterTop: 0, diameterBottom: 0.9, tessellation: 10 }, scene);
      m.material = flameMat; m.isPickable = false; return { mesh: m, side };
    });

    // ---- flight state -------------------------------------------------------------------------
    const f = { pos: new Vector3(0, 0, 0), vx: 0, vy: 0, yaw: 0, pitch: 0, bank: 0, speed: 40, throttle: 0.4, boost: false, score: 0, shots: 0, hull: 100, kills: 0, deaths: 0, torps: 6 };
    const keys = new Set();
    const MAX_PITCH = 1.3;
    const fwdOf = (yaw, pitch) => new Vector3(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));

    // ---- lasers -------------------------------------------------------------------------------
    const laserMat = new StandardMaterial("laserMat", scene);
    laserMat.disableLighting = true; laserMat.emissiveColor = new Color3(0.2, 1, 0.3);
    const lasers = [];
    const fire = () => {
      if (f.cooldown > 0) return false;
      f.cooldown = 0.16; f.shots += 1;
      const fw = fwdOf(f.yaw, f.pitch);
      const right = new Vector3(Math.cos(f.yaw), 0, -Math.sin(f.yaw));
      for (const side of [-1, 1]) {
        const m = MeshBuilder.CreateCylinder(`laser${f.shots}${side}`, { height: 6, diameter: 0.25 }, scene);
        m.material = laserMat; m.isPickable = false;
        m.position = f.pos.add(right.scale(side * 1.6)).add(fw.scale(3));
        m.rotation.set(Math.PI / 2 - f.pitch, f.yaw, 0);
        lasers.push({ mesh: m, vel: fw.scale(f.speed + 260), life: 1.6 });
      }
      return true;
    };
    const burst = (at) => {
      for (let i = 0; i < 10; i++) {
        const m = MeshBuilder.CreateSphere(`spark${rnd()}`, { diameter: 0.7, segments: 3 }, scene);
        const sm = new StandardMaterial("sparkMat", scene); sm.disableLighting = true; sm.emissiveColor = new Color3(1, 0.6 + rnd() * 0.3, 0.2);
        m.material = sm; m.position.copyFrom(at); m.isPickable = false;
        lasers.push({ mesh: m, vel: new Vector3((rnd() - 0.5) * 60, (rnd() - 0.5) * 60, (rnd() - 0.5) * 60), life: 0.6, spark: true });
      }
    };

    // ---- camera: chase, no user orbit ---------------------------------------------------------
    const cam = scene.activeCamera;
    cam.inputs?.clear?.();
    cam.lowerRadiusLimit = 0.01; cam.lowerBetaLimit = 0.001; cam.upperBetaLimit = Math.PI - 0.001; cam.maxZ = 12000; cam.minZ = 0.3; cam.fov = 0.95;

    // ---- HUD ----------------------------------------------------------------------------------
    const hud = document.createElement("div");
    hud.id = "flight-hud";
    hud.style.cssText = "position:fixed;inset:0;pointer-events:none;font:13px/1.4 system-ui,sans-serif;color:#bfe9ff;text-shadow:0 0 6px #000;z-index:2147483000;user-select:none";
    hud.innerHTML = `<div style="position:absolute;left:50%;top:50%;width:34px;height:34px;margin:-17px 0 0 -17px;border:2px solid rgba(120,255,160,.7);border-radius:50%"></div>
      <div style="position:absolute;left:50%;top:50%;width:4px;height:4px;margin:-2px 0 0 -2px;background:#7dffa0;border-radius:50%"></div>
      <div id="fh-lock" style="position:absolute;display:none;width:54px;height:54px;margin:-27px 0 0 -27px;border:2px solid #ff5a4d;border-radius:4px;box-shadow:0 0 8px #ff3b2e;font-size:11px;color:#ff8a80;text-align:center"><div id="fh-lockd" style="position:absolute;top:56px;left:-20px;width:94px"></div></div>
      <div style="position:absolute;left:24px;bottom:146px;width:180px;height:10px;border:1px solid rgba(160,230,255,.7);border-radius:6px;overflow:hidden"><div id="fh-hull" style="height:100%;width:100%;background:linear-gradient(90deg,#2ee6a8,#7dffa0)"></div></div>
      <div id="fh-mission" style="position:absolute;left:50%;top:14px;transform:translateX(-50%);text-align:center;font-size:14px;letter-spacing:.08em;padding:6px 16px;border:1px solid rgba(125,255,160,.45);border-radius:6px;background:rgba(0,20,10,.35)"></div>
      <div id="fh-banner" style="position:absolute;left:50%;top:38%;transform:translate(-50%,-50%);text-align:center;font-size:44px;font-weight:800;letter-spacing:.1em;display:none;text-shadow:0 0 18px #000"></div>
      <canvas id="fh-radar" width="150" height="150" style="position:absolute;right:24px;bottom:56px;border-radius:50%;background:rgba(0,25,20,.45);border:1px solid rgba(125,255,200,.5)"></canvas>
      <div id="fh-arrow" style="position:absolute;display:none;color:#ff6a5c;text-align:center;font-size:11px;text-shadow:0 0 6px #000"><div style="width:0;height:0;margin:0 auto;border-left:12px solid transparent;border-right:12px solid transparent;border-bottom:26px solid #ff5a4d;filter:drop-shadow(0 0 6px #ff3b2e)"></div><span></span></div>
      <div id="fh-msg" style="position:absolute;left:50%;top:30%;transform:translateX(-50%);font-size:26px;font-weight:700;color:#ff8a80;opacity:0;transition:opacity .4s"></div>
      <div id="fh-stats" style="position:absolute;left:24px;bottom:56px;font-size:15px"></div>
      <div id="fh-hint" style="position:absolute;right:20px;top:64px;text-align:right;opacity:.8;font-size:12px">W/S throttle &nbsp; A/D turn &nbsp; ↑/↓ pitch<br>Shift afterburner &nbsp; Space fire &nbsp; <b>B</b> proton torpedo (locked target) &nbsp; <b>R</b> restart mission &nbsp; Esc window / fullscreen</div>`;
    document.body.appendChild(hud);
    this._hud = hud;
    const stats = hud.querySelector("#fh-stats");
    const setHint = () => {
      if (!overlay) return;
      const live = ctx.surface.getInputMode() === "exclusive";
      hud.querySelector("#fh-hint").innerHTML = (live ? "W/S throttle &nbsp; A/D turn &nbsp; ↑/↓ pitch<br>Shift afterburner &nbsp; Space fire &nbsp; B torpedo &nbsp; R restart<br><b>Esc: release keyboard to the desktop</b>" : "<b>Desktop active</b> &mdash; ship is cruising<br><b>Esc: take the controls</b>");
    };
    if (overlay) { ctx.surface.setInputMode("exclusive"); setHint(); }

    // ---- input --------------------------------------------------------------------------------
    const norm = (k) => String(k || "").toLowerCase();
    const handle = (down) => (e) => {
      const k = norm(e.key);
      if (down && k === "escape") {
        if (overlay) { // release / re-grab the keyboard: passthrough lets you use the desktop while the ship keeps flying
          const next = ctx.surface.getInputMode() === "exclusive" ? "passthrough" : "exclusive";
          ctx.surface.setInputMode(next); keys.clear(); setHint();
        } else { const m = ctx.surface.getMode?.(); ctx.surface.setMode(m === "fullscreen" ? "bounded" : "fullscreen"); }
        return;
      }
      if (!["w", "s", "a", "d", "arrowup", "arrowdown", "arrowleft", "arrowright", " ", "shift", "b", "r"].includes(k)) return;
      if (e.preventDefault) e.preventDefault();
      if (down) keys.add(k); else keys.delete(k);
    };
    this._k = { down: handle(true), up: handle(false) };
    window.addEventListener("keydown", this._k.down);
    window.addEventListener("keyup", this._k.up);

    // ---- per-frame update ---------------------------------------------------------------------
    const dir = (neg, pos) => (keys.has(pos) ? 1 : 0) - (keys.has(neg) ? 1 : 0);
    // Scene state shared with the reloadable "systems/flight" module (see that file). The module holds the
    // behaviour; this rig holds the state, so hot-reloading the module never loses the ship, score or rocks.
    f.cooldown = 0;
    ctx.flightRig = { bodies: [{ mesh: planet, radius: 450 }, { mesh: gas, radius: 260 }, { mesh: sun, radius: 210 }], scene, f, keys, overlay, fwdOf, MAX_PITCH, fire, Vector3, Color3, MeshBuilder, ship, flames, flameMat, cam, backdrop, rocks, FIELD, rnd, burst, lasers, laserMat, dust, DUST_R, stats, enemies, bolts, boltMat, hud, torps: [] };
    const msgEl = hud.querySelector("#fh-msg");
    ctx.flightRig.message = (text, color = "#ff8a80") => { msgEl.textContent = text; msgEl.style.color = color; msgEl.style.opacity = "1"; clearTimeout(msgEl._t); msgEl._t = setTimeout(() => { msgEl.style.opacity = "0"; }, 1100); };
    const { definition: flightModule } = await ctx.loadModule("systems/flight");
    const flight = flightModule.create(ctx);
    world.installSystem("FlightSystem", flight);
    flight.initialize?.(); flight.start?.();
    ctx.registerReloadableSystem("systems/flight", "FlightSystem");

    // ---- capabilities (agent / test control through the same runtime.invoke path) -------------
    ctx.registerCapability("simulateKey", (key, isDown = true) => {
      window.dispatchEvent(new KeyboardEvent(isDown ? "keydown" : "keyup", { key: String(key), cancelable: true })); // same path as a real key press
      return { keys: [...keys] };
    });
    ctx.registerCapability("getFlightState", () => ({ position: [f.pos.x, f.pos.y, f.pos.z], yaw: f.yaw, pitch: f.pitch, speed: f.speed, throttle: f.throttle, boost: f.boost, score: f.score, shots: f.shots, lasers: lasers.filter((l) => !l.spark).length, rocks: rocks.length, surfaceMode: ctx.surface.getMode?.(), inputMode: ctx.surface.getInputMode?.(), overlay, hasFocus: document.hasFocus() }));
    ctx.registerCapability("getShipBounds", () => {
      const w = ship.mesh; w.computeWorldMatrix(true);
      const { min, max } = w.getHierarchyBoundingVectors(true), p = w.getAbsolutePosition();
      return { pos: [p.x, p.y, p.z], min: [min.x, min.y, min.z], max: [max.x, max.y, max.z], scale: [w.scaling.x, w.scaling.y, w.scaling.z], recentred: !!w._recentred, children: w.getChildren().map((c) => [c.name, c.position && [c.position.x, c.position.y, c.position.z]]) };
    });
    ctx.registerCapability("getCameraInfo", () => ({
      cam: [cam.position.x, cam.position.y, cam.position.z], fov: cam.fov, fovMode: cam.fovMode, aspect: scene.getEngine().getAspectRatio(cam),
      render: [scene.getEngine().getRenderWidth(), scene.getEngine().getRenderHeight()], ship: [f.pos.x, f.pos.y, f.pos.z], limits: ctx.flightRig?.limits || null,
      // where world offsets from the ship land on the render surface (pixels of the render buffer) -- ground truth for the limits
      projected: (() => {
        const { Matrix } = ctx.babylon, eng = scene.getEngine(), w = eng.getRenderWidth(), h = eng.getRenderHeight();
        const at = (dx, dy) => { const p = Vector3.Project(new Vector3(f.pos.x + dx, f.pos.y + dy, f.pos.z), Matrix.Identity(), scene.getTransformMatrix(), cam.viewport.toGlobal(w, h)); return [Math.round(p.x), Math.round(p.y)]; };
        return { centre: at(0, 0), left34: at(-34, 0), right34: at(34, 0), up17: at(0, 17), down17: at(0, -17) };
      })(),
    }));
    ctx.registerCapability("getBodies", () => (ctx.flightRig.bodies || []).map((b) => ({ name: b.mesh.name, distance: Math.round(Vector3.Distance(b.mesh.getAbsolutePosition(), f.pos)), radius: b.radius })));
    ctx.registerCapability("getMissionState", () => ({ ...(ctx.flightRig.mission || {}), kills: f.kills, deaths: f.deaths, hull: f.hull, torps: f.torps }));
    ctx.registerCapability("getCombatState", () => ({ hull: f.hull, kills: f.kills, deaths: f.deaths, score: f.score, enemies: enemies.map((e) => ({ alive: !e.deadUntil, hp: e.hp, dist: Math.round(Vector3.Distance(e.pos, f.pos)) })), bolts: bolts.length }));
    // Assist for tests/agents: point the ship at the nearest living enemy.
    ctx.registerCapability("aimAtNearest", () => {
      let best = null, bd = 1e9;
      for (const e of enemies) { if (e.deadUntil) continue; const d = Vector3.Distance(e.pos, f.pos); if (d < bd) { bd = d; best = e; } }
      if (!best) return { ok: false, reason: "no_enemy" };
      const lead = bd / (f.speed + 260); // lead the target by the laser flight time
      const to = best.pos.add(best.vel.scale(lead)).subtract(f.pos);
      f.yaw = Math.atan2(to.x, to.z); f.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, Math.atan2(to.y, Math.hypot(to.x, to.z))));
      return { ok: true, distance: Math.round(bd) };
    });
    // Point the ship at (or directly away from) a named world body: "planet", "gasGiant" or "sun".
    ctx.registerCapability("aimAtBody", (name, away = false) => {
      const b = (ctx.flightRig.bodies || []).find((x) => x.mesh.name === name);
      if (!b) return { ok: false, reason: "unknown_body" };
      const to = b.mesh.getAbsolutePosition().subtract(f.pos);
      f.yaw = Math.atan2(to.x, to.z) + (away ? Math.PI : 0);
      f.pitch = away ? -Math.atan2(to.y, Math.hypot(to.x, to.z)) : Math.atan2(to.y, Math.hypot(to.x, to.z));
      f.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, f.pitch));
      return { ok: true, distance: Math.round(to.length()) };
    });
    ctx.registerCapability("fire", () => ({ fired: fire() }));
    ctx.registerCapability("setInputMode", (mode) => { ctx.surface.setInputMode(mode); keys.clear(); setHint(); return ctx.surface.getInputMode(); });
    ctx.registerCapability("setSurfaceMode", (mode) => ctx.surface.setMode(mode));

    ctx.scheduler.setMode("animated");
    return world;
  }

  async unmount(ctx) {
    if (this._k) { window.removeEventListener("keydown", this._k.down); window.removeEventListener("keyup", this._k.up); this._k = null; }
    this._hud?.remove(); this._hud = null;
  }
}

window.__appmageEntryPointClass = SpaceFlightEntryPoint;
