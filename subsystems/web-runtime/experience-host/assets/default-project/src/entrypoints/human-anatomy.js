// Human anatomy, animated -- real organ models (Human Reference Atlas / Visible Human male, CC BY 4.0, credited
// automatically) in their true relative positions inside a translucent real skin shell, with a beating heart and
// breathing lungs driven by adjustable vitals.  Click an organ to focus it and read reference facts; toggle systems,
// isolate one, explode the view, change heart rate and breathing (Rest / Walk / Run presets), turn sound on.
//
// What is real and what is not: organ SHAPES, SIZES and POSITIONS are the real models (real-asset).  The MOTION
// (pulse, breathing, gut ripple, brain glow) and the rates are schematic and driven by the sliders -- labelled as such.
// The fact sheets are general reference values.  Not included (no verified free model in the catalog): skeleton, stomach,
// blood vessels.  No internet and not cached => the Experience stops and says so (OFFLINE), it never substitutes.
//
// Agents: every interaction emits an `anatomy.*` event (ExperienceRuntimeRpc.getEvents) and the capabilities
// getAnatomyState / select / setLayer / setVitals / setPreset / explode / isolate / retry drive it.  Content, UI and the
// asset list live here; the per-frame life is the reloadable `systems/anatomy`.  Selection, layers and vitals survive a
// hot reload of this file (serializeState / restoreState).
const ExperienceSDK = window.AppMageExperienceSDK;

class HumanAnatomyEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    const B = ctx.babylon;
    const { MeshBuilder, StandardMaterial, HemisphericLight, PointLight, Color3, Color4, Vector3, TransformNode, ActionManager, ExecuteCodeAction } = B;
    const scene = ctx.scene;
    const world = new ExperienceSDK.World(ctx);

    // ------------------------------------------------------------------ the catalog of organs (exact asset ids)
    const HRA = (file) => `appmage-search:hra:${file}`;
    const ORGANS = {
      skin:       { name: "Skin (body shell)", system: "skin", asset: HRA("VH_M_Skin.glb"), ghost: true },
      brain:      { name: "Brain", system: "nervous", asset: HRA("Allen_M_Brain.glb"), anim: "brain", glow: [0.4, 0.5, 1.0], special: "brain", labelLift: 0.1,
        facts: ["About 1.3 to 1.4 kg and roughly 86 billion neurons.", "Uses about 20% of the body's energy at rest.", "Placement in this model is approximate (the brain atlas uses its own coordinate frame)."] },
      lungs:      { name: "Lungs", system: "respiratory", asset: HRA("VH_M_Lung.glb"), anim: "lungs", explode: [0, 0.05, 0], labelLift: 0.13,
        facts: ["Resting breathing is about 12 to 20 breaths per minute.", "Total capacity is roughly 4 to 6 litres of air.", "Gas exchange happens across hundreds of millions of tiny air sacs (alveoli)."] },
      heart:      { name: "Heart", system: "circulatory", asset: HRA("VH_M_Heart.glb"), anim: "heart", glow: [1.0, 0.15, 0.1], explode: [0.02, 0, 0.12], labelLift: 0.02,
        facts: ["About the size of a fist and roughly 300 g, with four chambers.", "Resting heart rate is typically 60 to 100 beats per minute.", "Pumps about 5 litres of blood per minute at rest, and several times that in hard exercise."] },
      liver:      { name: "Liver", system: "digestive", asset: HRA("VH_M_Liver.glb"), explode: [0.1, -0.02, 0.08], labelLift: 0.05,
        facts: ["The largest internal organ, about 1.4 to 1.6 kg.", "Filters blood, makes bile, stores energy as glycogen and carries out hundreds of chemical jobs."] },
      kidneyL:    { name: "Left kidney", system: "urinary", asset: HRA("VH_M_Kidney_L.glb"), explode: [-0.12, -0.03, -0.1], labelLift: 0.04,
        facts: ["Each kidney is about 10 to 12 cm long.", "Together they filter around 180 litres of fluid a day to produce about 1 to 2 litres of urine."] },
      kidneyR:    { name: "Right kidney", system: "urinary", asset: HRA("VH_M_Kidney_R.glb"), explode: [0.12, -0.03, -0.1], labelLift: 0.04,
        facts: ["Sits slightly lower than the left kidney because of the liver above it.", "Together the kidneys filter around 180 litres of fluid a day."] },
      smallBowel: { name: "Small intestine", system: "digestive", asset: HRA("VH_M_Small_Intestine.glb"), anim: "gut", explode: [0, -0.1, 0.12], phase: 0, labelLift: 0.02,
        facts: ["Roughly 6 metres long in life, folded into the abdomen.", "Most digestion and nutrient absorption happens here."] },
      largeBowel: { name: "Large intestine", system: "digestive", asset: HRA("SBU_M_Intestine_Large.glb"), anim: "gut", explode: [0, -0.14, -0.1], phase: 1.7, labelLift: 0.02, special: "fit", fit: { center: [0, 0.06, 0.0], width: 0.3 },
        facts: ["About 1.5 metres long, framing the small intestine.", "Absorbs water and forms stool.", "Placement is approximate: this model comes from a different atlas than the rest of the body."] },
      spleen:     { name: "Spleen", system: "lymphatic", asset: HRA("VH_M_Spleen.glb"), explode: [-0.16, 0.02, -0.08], labelLift: 0.03,
        facts: ["About 12 cm long and roughly 150 g, tucked under the left ribs.", "Filters old red blood cells and supports the immune system."] },
      pancreas:   { name: "Pancreas", system: "digestive", asset: HRA("VH_M_Pancreas.glb"), explode: [0, 0.04, -0.14], labelLift: 0.03,
        facts: ["About 15 cm long, behind the stomach.", "Makes digestive enzymes, and the hormones insulin and glucagon that control blood sugar."] },
      bladder:    { name: "Urinary bladder", system: "urinary", asset: HRA("VH_M_Urinary_Bladder.glb"), explode: [0, -0.16, 0.08], labelLift: 0.03,
        facts: ["Stores urine; an adult bladder holds roughly 400 to 600 ml when full.", "Its muscular wall relaxes to fill and contracts to empty."] },
    };
    const SYSTEMS = { circulatory: "Circulatory", respiratory: "Respiratory", digestive: "Digestive", urinary: "Urinary", lymphatic: "Lymphatic", nervous: "Nervous", skin: "Skin shell" };
    const PRESETS = { sleep: { bpm: 52, breaths: 10 }, rest: { bpm: 72, breaths: 15 }, walk: { bpm: 95, breaths: 20 }, run: { bpm: 150, breaths: 35 } };

    // ------------------------------------------------------------------ look
    scene.clearColor = Color4.FromHexString("#070b18ff");
    new HemisphericLight("anatomyAmbient", new Vector3(0, 1, 0), scene).intensity = 0.85;
    { const key = new PointLight("anatomyKey", new Vector3(14, 22, 26), scene); key.intensity = 0.7; const rim = new PointLight("anatomyRim", new Vector3(-18, 10, -20), scene); rim.intensity = 0.45; }
    const BODY_SCALE = 10;                                   // 1 metre of body = 10 world units
    const bodyRoot = new TransformNode("bodyRoot", scene); bodyRoot.scaling.setAll(BODY_SCALE);
    const stage = MeshBuilder.CreateCylinder("stage", { height: 0.3, diameter: 15, tessellation: 64 }, scene);
    stage.position.y = -9.3; const stageMat = new StandardMaterial("stageMat", scene); stageMat.disableLighting = true; stageMat.emissiveColor = Color3.FromHexString("#14213d"); stage.material = stageMat; stage.isPickable = false;
    const ring = MeshBuilder.CreateTorus("stageRing", { diameter: 15, thickness: 0.12, tessellation: 64 }, scene); ring.position.y = -9.1;
    const ringMat = new StandardMaterial("ringMat", scene); ringMat.disableLighting = true; ringMat.emissiveColor = Color3.FromHexString("#3a86ff"); ring.material = ringMat; ring.isPickable = false;

    // ------------------------------------------------------------------ shared rig for the reloadable system
    const vitals = { bpm: 72, breaths: 15, paused: false, explode: 0, labels: true, rotate: true, sound: false };
    const cam = scene.activeCamera;
    cam.lowerRadiusLimit = 2.5; cam.upperRadiusLimit = 40; cam.minZ = 0.05; cam.maxZ = 400; cam.fov = 0.8; cam.wheelPrecision = 20;
    const BODY_CENTER = new Vector3(0, 0.35, 0);
    const rig = { scene, cam, B, vitals, organs: {}, bodyScale: BODY_SCALE, selected: null, hover: null, focus: null, userDragging: false };
    ctx.anatomyRig = rig;
    const homeView = () => { cam.alpha = -Math.PI / 2; cam.beta = Math.PI / 2.15; cam.radius = 19; cam.target = new Vector3(0, 0.3 * BODY_SCALE, 0); rig.focus = { target: new Vector3(0, 0.3 * BODY_SCALE, 0), radius: 19 }; };
    homeView();
    this._pointerObs = scene.onPointerObservable.add((pi) => { if (pi.type === 1) rig.userDragging = true; else if (pi.type === 2) rig.userDragging = false; });   // pause the turntable while dragging

    // ------------------------------------------------------------------ DOM
    const ui = document.createElement("div");
    ui.id = "anatomy-ui";
    ui.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483000;font-family:system-ui,Segoe UI,sans-serif;color:#e8f0ff;user-select:none";
    ui.innerHTML = `<style>
      #anatomy-ui .glass{background:rgba(10,16,34,.66);backdrop-filter:blur(10px);border:1px solid rgba(140,180,255,.22);border-radius:14px;pointer-events:auto}
      #anatomy-ui .title{position:absolute;left:18px;top:14px;padding:10px 16px}
      #anatomy-ui .title b{font-size:18px}#anatomy-ui .title div{font-size:12px;opacity:.7;margin-top:2px}
      #anatomy-ui .sys{position:absolute;left:18px;top:86px;padding:10px 12px;width:190px}
      #anatomy-ui .sys h4,#anatomy-ui .info h4,#anatomy-ui .vit h4{margin:0 0 6px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;opacity:.7}
      #anatomy-ui label.row{display:flex;align-items:center;gap:8px;padding:4px 2px;cursor:pointer;font-size:13px}
      #anatomy-ui .info{position:absolute;right:18px;top:14px;width:300px;padding:12px 14px;max-height:62vh;overflow:auto}
      #anatomy-ui .info .name{font-size:18px;font-weight:700}#anatomy-ui .info .sysn{font-size:12px;color:#8fd0ff;margin-bottom:6px}
      #anatomy-ui .info li{margin:5px 0;font-size:13px;line-height:1.35}
      #anatomy-ui .note{font-size:11px;opacity:.65;margin-top:8px;line-height:1.35}
      #anatomy-ui .vit{position:absolute;left:50%;bottom:44px;transform:translateX(-50%);padding:10px 16px;display:flex;gap:18px;align-items:center;flex-wrap:wrap;justify-content:center;max-width:94vw}
      #anatomy-ui .vit .grp{display:flex;flex-direction:column;gap:4px;min-width:150px}
      #anatomy-ui .vit .big{font-size:22px;font-weight:700;font-variant-numeric:tabular-nums}
      #anatomy-ui input[type=range]{width:150px;accent-color:#4da3ff}
      #anatomy-ui button{font:600 12px system-ui;background:rgba(77,163,255,.18);color:#e8f0ff;border:1px solid rgba(140,180,255,.4);border-radius:8px;padding:6px 10px;cursor:pointer}
      #anatomy-ui button:hover{background:rgba(77,163,255,.35)}#anatomy-ui button.on{background:#4da3ff;color:#06101f}
      #anatomy-ui .btns{display:flex;gap:6px;flex-wrap:wrap}
      #anatomy-ui .lab{position:absolute;transform:translate(-50%,-100%);padding:2px 8px;border-radius:10px;font-size:12px;background:rgba(8,14,30,.7);border:1px solid rgba(140,180,255,.35);pointer-events:auto;cursor:pointer;white-space:nowrap}
      #anatomy-ui .lab.sel{background:#ffd21f;color:#1a1300;border-color:#ffd21f}
      #anatomy-ui .status{position:absolute;left:50%;top:44%;transform:translate(-50%,-50%);padding:16px 22px;text-align:center;font-size:15px;max-width:440px}
      #anatomy-ui .fx{position:absolute;pointer-events:none;font-weight:800;text-shadow:0 0 8px #000}
    </style>
    <div class="glass title"><b>Human anatomy, animated</b><div>Real organ models (Visible Human, CC BY 4.0). Motion is schematic.</div></div>
    <div class="glass sys"><h4>Systems</h4><div class="syslist"></div><div style="margin-top:8px" class="btns"><button data-act="showall">Show all</button><button data-act="home">Reset view</button></div></div>
    <div class="glass info"><div class="infobody"></div></div>
    <div class="glass vit">
      <div class="grp"><h4 style="margin:0">Heart</h4><div><span class="big bpm">72</span> <span style="opacity:.7">beats/min</span></div><input class="rbpm" type="range" min="40" max="190" value="72"></div>
      <div class="grp"><h4 style="margin:0">Breathing</h4><div><span class="big br">15</span> <span style="opacity:.7">breaths/min</span></div><input class="rbr" type="range" min="6" max="45" value="15"></div>
      <div class="grp"><h4 style="margin:0">Exploded view</h4><input class="rex" type="range" min="0" max="100" value="0"></div>
      <div class="btns presets"><button data-preset="sleep">Sleep</button><button data-preset="rest" class="on">Rest</button><button data-preset="walk">Walk</button><button data-preset="run">Run</button></div>
      <div class="btns toggles"><button data-tog="paused">Pause</button><button data-tog="labels" class="on">Labels</button><button data-tog="rotate" class="on">Rotate</button><button data-tog="sound">Sound off</button></div>
    </div>
    <div class="glass status" style="display:none"></div>
    <div class="labels"></div>`;
    document.body.appendChild(ui);
    this._ui = ui;
    const $ = (q) => ui.querySelector(q);
    const emit = (kind, detail) => ctx.emitEvent(`anatomy.${kind}`, detail);

    // ------------------------------------------------------------------ sound (synthesized heartbeat + breath, off by default)
    const base = (ctx.moduleRegistry && ctx.moduleRegistry.projectPath) || "";
    const audioLog = [];
    const cue = (name, volume) => { audioLog.push({ cue: name, at: Date.now() }); if (audioLog.length > 40) audioLog.shift(); try { ctx.audio.play(name, { url: `${base}/assets/sounds/${name}.wav`, volume }); } catch (err) { emit("audio.error", { cue: name, message: String(err && err.message || err) }); } };
    rig.onBeat = () => { if (vitals.sound && vitals.bpm <= 175) cue("heartbeat", 0.4); };
    rig.onBreath = () => { if (vitals.sound) cue("breath", 0.22); };

    // ------------------------------------------------------------------ loading the real organs
    const status = (html, retry) => { const s = $(".status"); if (!html) { s.style.display = "none"; return; } s.style.display = "block"; s.innerHTML = html + (retry ? `<div style="margin-top:10px"><button data-act="retry">Retry</button></div>` : ""); };
    const loadState = { total: Object.keys(ORGANS).length, ready: 0, failed: {}, started: false };
    const colorOf = (c) => ({ r: c.r, g: c.g, b: c.b });
    const adoptModel = (id, container, spec) => {
      const roots = [...container.meshes.filter((m) => !m.parent), ...container.transformNodes.filter((n) => !n.parent)];
      // native bounds (metres, shared body frame) BEFORE reparenting
      let min = null, max = null;
      for (const m of container.meshes) {
        if (!m.getTotalVertices || m.getTotalVertices() === 0) continue;
        m.computeWorldMatrix(true); const bb = m.getBoundingInfo().boundingBox, a = bb.minimumWorld, z = bb.maximumWorld;
        min = min ? new Vector3(Math.min(min.x, a.x), Math.min(min.y, a.y), Math.min(min.z, a.z)) : a.clone();
        max = max ? new Vector3(Math.max(max.x, z.x), Math.max(max.y, z.y), Math.max(max.z, z.z)) : z.clone();
      }
      let center = min.add(max).scale(0.5);
      const holder = new TransformNode(`${id}-model`, scene);
      const pivot = new TransformNode(`${id}-pivot`, scene);
      for (const r of roots) r.parent = holder;
      if (spec.special === "fit") {      // an organ from another atlas: scale to a plausible width and seat it in the abdomen
        const w = Math.max(0.001, max.x - min.x), sc = spec.fit.width / w;
        holder.scaling.setAll(sc); holder.position = center.scale(-sc); center = new Vector3(...spec.fit.center);
      } else if (spec.special === "brain") {   // the atlas brain has its own frame: scale to ~14 cm wide and seat it in the skull
        const w = Math.max(0.001, max.x - min.x), s = 0.14 / w;
        holder.scaling.setAll(s); holder.position = center.scale(-s);
        const skullTop = rig.skinTop ?? 0.915; center = new Vector3(0, skullTop - 0.115, 0.0);
      } else holder.position = center.scale(-1);
      holder.parent = pivot; pivot.parent = bodyRoot; pivot.position.copyFrom(center);
      const meshes = container.meshes.filter((m) => m.getTotalVertices && m.getTotalVertices() > 0);
      const glowMats = [], seen = new Set();
      for (const m of meshes) {
        const mat = m.material;
        if (!mat) continue;
        if (spec.ghost) { mat.alpha = 0.1; if (mat.transparencyMode !== undefined) mat.transparencyMode = 2; mat.backFaceCulling = false; m.isPickable = false; if ("metallic" in mat) { mat.metallic = 0; mat.roughness = 0.9; } continue; }
        if ("metallic" in mat) { mat.metallic = 0; mat.roughness = 0.5; }
        if (!seen.has(mat) && mat.emissiveColor) { seen.add(mat); const a = mat.albedoColor || mat.diffuseColor; const e = a ? new Color3(a.r * 0.28, a.g * 0.28, a.b * 0.28) : new Color3(0.1, 0.1, 0.1); mat.emissiveColor = e; glowMats.push({ mat, base: colorOf(e) }); }
        m.isPickable = true;
        m.actionManager = new ActionManager(scene);
        m.actionManager.registerAction(new ExecuteCodeAction(ActionManager.OnPointerOverTrigger, () => { rig.hover = id; ctx.emitEvent("interaction.hover", { entityId: id, state: "enter" }); }));
        m.actionManager.registerAction(new ExecuteCodeAction(ActionManager.OnPointerOutTrigger, () => { if (rig.hover === id) rig.hover = null; }));
        m.actionManager.registerAction(new ExecuteCodeAction(ActionManager.OnPickTrigger, () => { ctx.emitEvent("interaction.select", { entityId: id }); select(id); }));
      }
      const dirv = spec.explode ? new Vector3(...spec.explode) : new Vector3(0, 0, 0);
      const entity = world.addEntity(new ExperienceSDK.Entity(id, { mesh: pivot }));
      entity.setFidelity("real-asset", `${spec.name} (Visible Human Project / Human Reference Atlas)`);
      const o = rig.organs[id] = { id, name: spec.name, system: spec.system, spec, pivot, center, meshes, glowMats, glow: spec.glow ? { r: spec.glow[0], g: spec.glow[1], b: spec.glow[2] } : null, explodeDir: dirv, visible: true, anim: spec.anim, phase: spec.phase, labelLift: spec.labelLift };
      if (!spec.ghost) {
        const lab = document.createElement("div"); lab.className = "lab"; lab.dataset.organ = id; lab.textContent = spec.name; lab.onclick = () => select(id); $(".labels").appendChild(lab); o.label = lab;
      }
      if (id === "skin") rig.skinTop = max.y;
    };
    const requestOrgan = (id) => {
      const spec = ORGANS[id];
      ctx.assets.require(`organ-${id}`, { type: "model", assetId: spec.asset }, {
        onReady: async (r) => {
          try {
            const container = await ctx.assets.loadModel(r.localPath, { pluginExtension: ".glb" });
            adoptModel(id, container, spec); loadState.ready += 1; delete loadState.failed[id]; progress();
          } catch (err) { loadState.failed[id] = { code: "MODEL_LOAD_FAILED", message: String(err && err.message || err) }; progress(); }
        },
      });
    };
    const progress = () => {
      const failedIds = Object.keys(loadState.failed);
      if (loadState.ready >= loadState.total) { status(""); applyLayers(); emit("loaded", { organs: Object.keys(rig.organs) }); return; }
      const off = failedIds.find((k) => loadState.failed[k].code === "OFFLINE");
      if (off) { status(`<b>No internet connection.</b><br>The real anatomical models have to be downloaded the first time, and this machine is offline. Connect and retry; nothing is shown in their place.`, true); return; }
      if (failedIds.length) { status(`<b>Could not load: ${failedIds.map((k) => ORGANS[k].name).join(", ")}</b><br>${loadState.failed[failedIds[0]].message}`, true); return; }
      status(`Loading real anatomy: <b>${loadState.ready}/${loadState.total}</b> models`);
    };
    ctx.events.addEventListener("assetStatusChanged", (e) => {
      const m = /^organ-(.+)$/.exec(e.detail.logicalId || ""); if (!m) return;
      if (e.detail.status === "failed") { loadState.failed[m[1]] = e.detail.error || { code: "UNKNOWN" }; progress(); }
    });
    const startLoading = () => { loadState.started = true; loadState.ready = Object.keys(rig.organs).length; loadState.failed = {}; progress(); for (const id of Object.keys(ORGANS)) if (!rig.organs[id]) requestOrgan(id); };

    // ------------------------------------------------------------------ interaction
    const infoPanel = (id) => {
      const o = rig.organs[id], spec = ORGANS[id];
      if (!o) { $(".infobody").innerHTML = `<div class="name">Pick an organ</div><div class="note">Click an organ or its label. Drag to turn the body, scroll to zoom.</div><div class="note"><b>Not included:</b> skeleton, stomach and blood vessels (no verified free model in the catalog yet). Organ shapes and positions are real; the motion is schematic.</div>`; return; }
      $(".infobody").innerHTML = `<div class="name">${spec.name}</div><div class="sysn">${SYSTEMS[spec.system]} system</div>
        <ul style="margin:0;padding-left:18px">${(spec.facts || ["Translucent real skin shell for context."]).map((f) => `<li>${f}</li>`).join("")}</ul>
        <div class="btns" style="margin-top:10px"><button data-act="isolate" data-sys="${spec.system}">Isolate ${SYSTEMS[spec.system]}</button><button data-act="clear">Clear</button></div>
        <div class="note">General reference values, not medical advice. Model: Human Reference Atlas (Visible Human male), CC BY 4.0 (credit shown automatically).</div>`;
    };
    const select = (id) => {
      const o = id ? rig.organs[id] : null;
      rig.selected = o ? id : null; infoPanel(rig.selected);
      if (o) { const wp = o.pivot.getAbsolutePosition(); const size = Math.max(0.15, ...[...o.meshes].map((m) => { const bb = m.getBoundingInfo().boundingBox; return bb.extendSizeWorld.length(); })); rig.focus = { target: wp.clone(), radius: Math.min(30, Math.max(5, size * 4.2)) }; }
      else rig.focus = { target: new Vector3(0, 0.3 * BODY_SCALE, 0), radius: 19 };
      emit("select", { id: rig.selected, name: o ? o.name : null });
      return { ok: !id || !!o, selected: rig.selected };
    };
    const layerOn = {}; for (const k of Object.keys(SYSTEMS)) layerOn[k] = true;
    const applyLayers = () => {
      for (const id in rig.organs) rig.organs[id].visible = !!layerOn[rig.organs[id].system];
      for (const [k, v] of Object.entries(layerOn)) { const cb = $(`input[data-layer="${k}"]`); if (cb) cb.checked = v; }
      if (rig.selected && rig.organs[rig.selected] && !rig.organs[rig.selected].visible) select(null);
    };
    const setLayer = (sys, on) => { if (!(sys in layerOn)) return { ok: false, reason: "unknown_system" }; layerOn[sys] = !!on; applyLayers(); emit("layer", { system: sys, visible: !!on }); return { ok: true, layers: { ...layerOn } }; };
    const isolate = (sys) => { if (!(sys in layerOn)) return { ok: false, reason: "unknown_system" }; for (const k of Object.keys(layerOn)) layerOn[k] = (k === sys) || (k === "skin" && sys !== "skin"); applyLayers(); emit("layer", { isolate: sys, layers: { ...layerOn } }); return { ok: true, layers: { ...layerOn } }; };
    const syncVitalsUi = () => {
      $(".bpm").textContent = Math.round(vitals.bpm); $(".br").textContent = Math.round(vitals.breaths); $(".rbpm").value = vitals.bpm; $(".rbr").value = vitals.breaths; $(".rex").value = Math.round(vitals.explode * 100);
      for (const b of ui.querySelectorAll("[data-tog]")) { const k = b.dataset.tog; const on = !!vitals[k]; b.classList.toggle("on", k === "paused" ? on : on); if (k === "paused") b.textContent = on ? "Resume" : "Pause"; if (k === "sound") b.textContent = on ? "Sound on" : "Sound off"; }
      const match = Object.entries(PRESETS).find(([, p]) => p.bpm === Math.round(vitals.bpm) && p.breaths === Math.round(vitals.breaths));
      for (const b of ui.querySelectorAll("[data-preset]")) b.classList.toggle("on", !!match && match[0] === b.dataset.preset);
    };
    const setVitals = (v = {}) => {
      if (v.bpm != null) vitals.bpm = Math.max(30, Math.min(220, Number(v.bpm)));
      if (v.breaths != null) vitals.breaths = Math.max(4, Math.min(60, Number(v.breaths)));
      syncVitalsUi(); emit("vitals", { bpm: vitals.bpm, breathsPerMin: vitals.breaths }); return { ok: true, bpm: vitals.bpm, breaths: vitals.breaths };
    };
    const setPreset = (name) => { const p = PRESETS[name]; if (!p) return { ok: false, reason: "unknown_preset" }; const r = setVitals(p); emit("preset", { name }); return { ...r, preset: name }; };
    const setExplode = (v) => { vitals.explode = Math.max(0, Math.min(1, Number(v))); syncVitalsUi(); emit("explode", { value: +vitals.explode.toFixed(2) }); return { ok: true, explode: vitals.explode }; };
    const toggle = (k, v) => { vitals[k] = v === undefined ? !vitals[k] : !!v; if (k === "sound" && vitals.sound) { rig.audioUnlocked = true; } syncVitalsUi(); emit("toggle", { [k]: vitals[k] }); return { ok: true, [k]: vitals[k] }; };

    ui.addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      if (b.dataset.preset) setPreset(b.dataset.preset);
      else if (b.dataset.tog) toggle(b.dataset.tog);
      else if (b.dataset.act === "isolate") isolate(b.dataset.sys);
      else if (b.dataset.act === "clear") select(null);
      else if (b.dataset.act === "showall") { for (const k of Object.keys(layerOn)) layerOn[k] = true; applyLayers(); emit("layer", { showAll: true }); }
      else if (b.dataset.act === "home") { select(null); homeView(); }
      else if (b.dataset.act === "retry") { emit("retry", {}); startLoading(); }
    });
    ui.addEventListener("input", (e) => {
      const t = e.target;
      if (t.classList.contains("rbpm")) setVitals({ bpm: Number(t.value) });
      else if (t.classList.contains("rbr")) setVitals({ breaths: Number(t.value) });
      else if (t.classList.contains("rex")) setExplode(Number(t.value) / 100);
      else if (t.dataset.layer) setLayer(t.dataset.layer, t.checked);
    });
    for (const [k, label] of Object.entries(SYSTEMS)) {
      const row = document.createElement("label"); row.className = "row"; row.innerHTML = `<input type="checkbox" data-layer="${k}" checked> ${label}`; $(".syslist").appendChild(row);
    }
    infoPanel(null); syncVitalsUi();

    // ------------------------------------------------------------------ capabilities for agents and tests
    ctx.registerCapability("getAnatomyState", () => ({
      loaded: Object.keys(rig.organs), loading: { ready: loadState.ready, total: loadState.total, failed: loadState.failed },
      selected: rig.selected, layers: { ...layerOn }, vitals: { ...vitals }, explodeNow: +(rig.explodeNow || 0).toFixed(3), pulse: +(rig.pulse || 0).toFixed(3), pulsePeak: (() => { const v = +(rig.pulsePeak || 0).toFixed(3); rig.pulsePeak = 0; return v; })(),
      heartPhase: +((rig.heartPhase || 0)).toFixed(2), breathPhase: +((rig.breathPhase || 0)).toFixed(2), audio: { recent: audioLog.slice(-6).map((c) => c.cue) },
      organs: Object.fromEntries(Object.entries(rig.organs).map(([k, o]) => [k, { visible: o.visible, system: o.system, dim: o.dim === undefined ? null : +o.dim.toFixed(2), meshVisibility: o.meshes[0] ? +o.meshes[0].visibility.toFixed(2) : null, scale: [+o.pivot.scaling.x.toFixed(3), +o.pivot.scaling.y.toFixed(3), +o.pivot.scaling.z.toFixed(3)] }])),
    }));
    // Render diagnostics: why is an organ not drawing? (enabled / visibility / material / frustum / camera)
    ctx.registerCapability("getRenderDiag", (id = "heart") => {
      const o = rig.organs[id]; if (!o) return { ok: false, reason: "not_loaded" };
      const ms = o.meshes.slice(0, 4).map((m) => ({ name: m.name, enabled: m.isEnabled(), isVisible: m.isVisible, visibility: m.visibility, verts: m.getTotalVertices(), hasMaterial: !!m.material, matClass: m.material && m.material.getClassName(), matAlpha: m.material && m.material.alpha, matDisposed: m.material ? !!(m.material.isDisposed ? m.material.isDisposed() : m.material._disposed) : null, inFrustum: cam.isInFrustum(m), disposed: m.isDisposed() }));
      const c = o.pivot.getAbsolutePosition();
      return { ok: true, id, pivotEnabled: o.pivot.isEnabled(), pivotWorld: [c.x, c.y, c.z], cam: { pos: [cam.position.x, cam.position.y, cam.position.z], target: [cam.target.x, cam.target.y, cam.target.z], radius: cam.radius, alpha: cam.alpha, beta: cam.beta }, activeCamera: scene.activeCamera === cam, meshCountInScene: scene.meshes.length, sample: ms };
    });
    ctx.registerCapability("resetView", () => { select(null); homeView(); emit("resetView", {}); return { ok: true }; });
    ctx.registerCapability("setZoom", (radius) => { cam.radius = Number(radius); rig.focus = { target: cam.target.clone(), radius: Number(radius) }; return { ok: true, radius: cam.radius }; });
    ctx.registerCapability("getCameraState", () => ({ alpha: cam.alpha, beta: cam.beta, radius: cam.radius, target: [cam.target.x, cam.target.y, cam.target.z], pos: [cam.position.x, cam.position.y, cam.position.z], minZ: cam.minZ, maxZ: cam.maxZ, lower: cam.lowerRadiusLimit, upper: cam.upperRadiusLimit, focus: rig.focus && { r: rig.focus.radius, t: [rig.focus.target.x, rig.focus.target.y, rig.focus.target.z] } }));
    ctx.registerCapability("select", (id) => select(id));
    ctx.registerCapability("setLayer", (sys, on) => setLayer(sys, on));
    ctx.registerCapability("isolate", (sys) => isolate(sys));
    ctx.registerCapability("setVitals", (v) => setVitals(v));
    ctx.registerCapability("setPreset", (name) => setPreset(name));
    ctx.registerCapability("explode", (v) => setExplode(v));
    ctx.registerCapability("toggle", (k, v) => toggle(k, v));
    ctx.registerCapability("retry", () => { startLoading(); return { ok: true }; });
    ctx.registerCapability("getSceneStats", () => ({ meshes: scene.meshes.length, lights: scene.lights.length, materials: scene.materials.length, nodes: scene.transformNodes.length }));
    ctx.registerCapability("getAudioState", () => ({ sound: vitals.sound, recent: audioLog.slice(-8).map((c) => c.cue), total: audioLog.length, sounds: [...(ctx.audio._sounds || new Map()).entries()].map(([name, s]) => ({ name, ready: !!(s.isReady && s.isReady()), playing: !!s.isPlaying })) }));

    const stageEntity = world.addEntity(new ExperienceSDK.Entity("stage", { mesh: stage }));
    stageEntity.setFidelity("illustrative", "display stage; organ motion and rates are schematic");
    const { definition: sysModule } = await ctx.loadModule("systems/anatomy");
    const system = sysModule.create(ctx);
    world.installSystem("AnatomySystem", system); system.initialize?.(); system.start?.();
    ctx.registerReloadableSystem("systems/anatomy", "AnatomySystem");

    this._api = { select, setLayer, setVitals, toggle, setExplode, layerOn, vitals, rig, applyLayers, syncVitalsUi, total: Object.keys(ORGANS).length };
    ctx.scheduler.setMode("animated");
    startLoading();
    return world;
  }

  // survive an in-place hot reload of this file: selection, layers, vitals, view
  serializeState() {
    const a = this._api; if (!a) return null;
    const cam = a.rig.cam;
    return { selected: a.rig.selected, layers: { ...a.layerOn }, vitals: { ...a.vitals }, view: { alpha: cam.alpha, beta: cam.beta, radius: cam.radius } };
  }
  restoreState(ctx, st) {
    const a = this._api; if (!a || !st) return;
    Object.assign(a.vitals, st.vitals || {}); Object.assign(a.layerOn, st.layers || {});
    a.syncVitalsUi();
    const cam = a.rig.cam; if (st.view) { cam.alpha = st.view.alpha; cam.beta = st.view.beta; cam.radius = st.view.radius; }
    // organs load asynchronously: re-apply once they exist
    const apply = () => { if (Object.keys(a.rig.organs).length >= a.total) { a.applyLayers(); if (st.selected) a.select(st.selected); } else setTimeout(apply, 400); };
    apply();
  }

  async unmount(ctx) {
    try { for (const n of ["heartbeat", "breath"]) ctx?.audio?.stop(n); } catch (_) { /* nothing playing */ }
    if (this._pointerObs && ctx?.scene) ctx.scene.onPointerObservable.remove(this._pointerObs);
    this._ui?.remove(); this._ui = null;
  }
}

window.__appmageEntryPointClass = HumanAnatomyEntryPoint;
