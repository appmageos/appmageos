// "The Vanishing Emerald" -- an interactive 3D detective comic in the clear-line tradition (Tintin-style): flat colour,
// bold ink outlines, a boy reporter (Rex) and his terrier (Snap), six panels, clues to find, suspects to question, one
// accusation that matters, and a rooftop chase.
//
// Panels: street -> museum hall (find clues) -> cafe (question suspects) -> accusation -> rooftop chase -> the end.
// Controls: click the glowing hotspots / suspects; Right-arrow or Space = next panel; Left-arrow = back; 1/2/3 pick a
// suspect (cafe: question, accusation: accuse); R restarts at the end.
//
// Agents: every story beat emits an event (comic.clue.found, comic.suspect.questioned, comic.accusation, comic.page ...)
// readable with ExperienceRuntimeRpc.getEvents, and capabilities getComicState / goToPage / next / prev / inspect /
// question / accuse / restart drive and inspect it. The art is procedural and labelled illustrative (it is fiction).
// Per-frame behaviour (camera, balloons, rain, chase) lives in the reloadable "systems/comic".
const ExperienceSDK = window.AppMageExperienceSDK;

class DetectiveComicEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    const B = ctx.babylon;
    const { MeshBuilder, StandardMaterial, HemisphericLight, Color3, Color4, Vector3, TransformNode, ActionManager, ExecuteCodeAction, DynamicTexture, GlowLayer } = B;
    const scene = ctx.scene;
    const world = new ExperienceSDK.World(ctx);
    const hex = (h) => Color3.FromHexString(h);

    // ---------------------------------------------------------------- look: flat colour + ink
    scene.clearColor = Color4.FromHexString("#0c1233ff");
    new HemisphericLight("ambient", new Vector3(0, 1, 0), scene).intensity = 0.62;
    { const key = new B.PointLight("key", new Vector3(-12, 16, 24), scene); key.intensity = 0.55; }   // warm key light for the lit characters
    const flatCache = new Map();
    const flat = (color, alpha = 1) => {
      const key = `${color}|${alpha}`;
      if (flatCache.has(key)) return flatCache.get(key);
      const m = new StandardMaterial(`flat${flatCache.size}`, scene);
      m.disableLighting = true; m.diffuseColor = Color3.Black(); m.specularColor = Color3.Black(); m.emissiveColor = hex(color);
      if (alpha < 1) m.alpha = alpha;
      flatCache.set(key, m); return m;
    };
    const INK = Color3.Black();
    // round shapes get a silhouette outline, boxy ones crisp edges -- together the "clear line" look
    const inkRound = (mesh, w = 0.05) => { mesh.renderOutline = true; mesh.outlineColor = INK; mesh.outlineWidth = w; return mesh; };
    const inkBox = (mesh, w = 5) => { mesh.enableEdgesRendering(); mesh.edgesWidth = w; mesh.edgesColor = new Color4(0, 0, 0, 1); return mesh; };

    let pageRoot = null;           // everything belonging to the current panel (disposed on page change)
    const actors = {};             // name -> { root, headY, baseY, phase, tail? }
    const hotspots = {};           // id -> { mesh, found, phase }
    const balloons = [];           // { el, who, dx, dy }
    const rain = [];

    const part = (parent, mesh, color, x, y, z, ink = "round", alpha = 1) => {
      mesh.parent = parent; mesh.position.set(x, y, z); mesh.material = lit ? toon(color, alpha) : flat(color, alpha); mesh.isPickable = false;
      if (ink === "round") inkRound(mesh); else if (ink === "edge") inkBox(mesh);
      return mesh;
    };
    const box = (parent, w, h, d, color, x, y, z, ink = "edge", alpha = 1) => part(parent, MeshBuilder.CreateBox("b", { width: w, height: h, depth: d }, scene), color, x, y, z, ink, alpha);
    const ball = (parent, dia, color, x, y, z, sy = 1, ink = "round") => { const m = part(parent, MeshBuilder.CreateSphere("s", { diameter: dia, segments: 16 }, scene), color, x, y, z, ink); m.scaling.y = sy; return m; };
    const cyl = (parent, h, dTop, dBot, color, x, y, z, ink = "round", tess = 20) => part(parent, MeshBuilder.CreateCylinder("c", { height: h, diameterTop: dTop, diameterBottom: dBot, tessellation: tess }, scene), color, x, y, z, ink);

    // ---------------------------------------------------------------- characters (all face +Z)
    // v2 (hot-reloaded in while the comic ran): proper proportions, ears/brows/neck/collar/cuffs, plus-fours and
    // socks, a real quiff, an expressive terrier, and soft "toon" shading from a key light on top of the ink lines.
    // Characters use lit two-tone materials; the sets stay flat so the figures read as the subject of each panel.
    const toonCache = new Map();
    const toon = (color, alpha = 1) => {
      const key = `${color}|${alpha}`;
      if (toonCache.has(key)) return toonCache.get(key);
      const c = hex(color), m = new StandardMaterial(`toon${toonCache.size}`, scene);
      m.diffuseColor = c.scale(0.8); m.emissiveColor = c.scale(0.44); m.specularColor = new Color3(0.08, 0.08, 0.08); m.specularPower = 24;
      if (alpha < 1) m.alpha = alpha;
      toonCache.set(key, m); return m;
    };
    let lit = false;   // while building a character, parts get the lit toon material instead of the flat set material
    const L = (fn) => { lit = true; try { return fn(); } finally { lit = false; } };
    const skinOf = (o) => o.skin || "#f6cfa8";
    const makeHuman = (name, o) => L(() => {
      const root = new TransformNode(`actor-${name}`, scene); root.parent = pageRoot;
      const skin = skinOf(o), shoe = o.shoes || "#4a2f1d";
      // legs: knee-length breeches (plus-fours) bulging at the knee, striped socks, rounded shoes
      for (const sx of [-1, 1]) {
        const x = sx * 0.21;
        cyl(root, 0.55, 0.38, 0.5, o.pants, x, 1.28, 0, "round");                              // thigh
        ball(root, 0.56, o.pants, x, 0.98, 0.02, 0.75);                                       // knee puff
        cyl(root, 0.62, 0.26, 0.24, o.socks || "#e8e2d0", x, 0.58, 0, "round");               // sock
        for (const y of [0.45, 0.65]) cyl(root, 0.07, 0.28, 0.28, o.sockBand || "#2f6fb5", x, y, 0, null);
        ball(root, 0.5, shoe, x, 0.16, 0.12, 0.5).scaling.z = 1.5;                             // shoe
      }
      // torso: sweater, shirt collar, belt, buttons
      cyl(root, 1.2, 0.84, 1.02, o.coat, 0, 2.0, 0, "round");
      cyl(root, 0.13, 1.06, 1.06, o.belt || "#3a2a1a", 0, 1.5, 0, "round");
      box(root, 0.16, 0.12, 0.05, "#d8b45a", 0, 1.5, 0.52, "none");                          // buckle
      ball(root, 0.62, o.collar || "#f5f1e6", 0, 2.64, 0.06, 0.38);                          // shirt collar
      for (const y of [1.85, 2.1, 2.35]) ball(root, 0.06, "#222", 0, y, 0.51, 1, null);        // buttons
      // arms with sleeves, cuffs, hands
      for (const sx of [-1, 1]) {
        const arm = new TransformNode("arm", scene); arm.parent = root; arm.position.set(sx * 0.58, 2.5, 0); arm.rotation.z = sx * 0.16;
        cyl(arm, 0.95, 0.3, 0.28, o.coat, 0, -0.45, 0, "round");
        cyl(arm, 0.12, 0.3, 0.3, o.cuff || "#e9e4d4", 0, -0.96, 0, "round");
        ball(arm, 0.3, skin, 0, -1.12, 0.02); ball(arm, 0.12, skin, sx * -0.1, -1.1, 0.13, 1, null);
      }
      // neck + head with ears, brows, dot eyes (with highlight), round nose, small mouth
      cyl(root, 0.3, 0.3, 0.34, skin, 0, 2.78, 0, "round");
      const head = ball(root, 1.0, skin, 0, 3.2, 0);
      for (const sx of [-1, 1]) {
        ball(root, 0.2, skin, sx * 0.5, 3.18, 0, 1.2);                                                       // ears
        ball(root, 0.095, "#000000", sx * 0.17, 3.24, 0.46, 1, null);                                         // eyes
        ball(root, 0.03, "#ffffff", sx * 0.17 + 0.02, 3.27, 0.5, 1, null);
        const brow = box(root, 0.2, 0.035, 0.04, "#2b1a0e", sx * 0.17, 3.38, 0.46, "none"); brow.rotation.z = sx * -0.18;
      }
      ball(root, 0.14, skin, 0, 3.1, 0.5);                                                                    // nose
      const mouth = box(root, 0.22, 0.03, 0.03, "#7a2f25", 0, 2.93, 0.48, "none"); mouth.rotation.z = 0.04;
      ball(root, 0.16, "#f19a8a", -0.3, 3.0, 0.4, 0.6, null); ball(root, 0.16, "#f19a8a", 0.3, 3.0, 0.4, 0.6, null);   // cheeks
      if (o.hair) { // the quiff: a swept cap with three curls climbing forward
        ball(root, 1.06, o.hair, 0, 3.55, -0.04, 0.5);
        ball(root, 0.5, o.hair, 0.08, 3.84, 0.16, 0.9); ball(root, 0.38, o.hair, 0.18, 3.98, 0.34, 0.9); ball(root, 0.26, o.hair, 0.28, 4.04, 0.5, 0.9);
      }
      if (o.hat === "bowler") { cyl(root, 0.08, 1.4, 1.4, "#15151a", 0, 3.7, 0, "round"); ball(root, 0.98, "#15151a", 0, 3.92, 0, 0.72); cyl(root, 0.06, 1.0, 1.0, "#c0392b", 0, 3.76, 0, "round"); }
      if (o.hat === "cap") { cyl(root, 0.38, 1.0, 1.1, "#16213f", 0, 3.82, 0, "round"); box(root, 0.82, 0.07, 0.5, "#0e1530", 0, 3.66, 0.56, "edge"); ball(root, 0.14, "#d8b45a", 0, 3.84, 0.56, 1, null); }
      if (o.whiteHair) { ball(root, 0.52, "#f4f4f4", -0.52, 3.3, 0, 1.2); ball(root, 0.52, "#f4f4f4", 0.52, 3.3, 0, 1.2); ball(root, 0.8, "#f4f4f4", 0, 3.68, -0.1, 0.45); }
      if (o.glasses) { for (const sx of [-1, 1]) { const g = MeshBuilder.CreateTorus("g", { diameter: 0.3, thickness: 0.04, tessellation: 20 }, scene); g.parent = root; g.position.set(sx * 0.17, 3.24, 0.5); g.rotation.x = Math.PI / 2; g.material = flat("#000000"); g.isPickable = false; } }
      if (o.scarf) { ball(root, 1.0, o.scarf, 0, 2.7, 0, 0.3); const tail = box(root, 0.22, 0.7, 0.08, o.scarf, 0.28, 2.3, 0.5, "edge"); tail.rotation.z = 0.12; }
      const a = { root, headY: 4.0, baseY: 0, phase: Math.random() * 6 };
      actors[name] = a; return a;
    });
    // Snap: a wire-haired terrier -- long muzzle, folded ears, brow tufts, beard, red collar with a tag, upright wiry tail
    const makeDog = (name) => L(() => {
      const root = new TransformNode(`actor-${name}`, scene); root.parent = pageRoot;
      const fur = "#fbfbf8", shade = "#e3e3dc";
      ball(root, 1.35, fur, 0, 0.92, -0.05, 0.78).scaling.z = 1.45;                           // body
      ball(root, 0.9, fur, 0, 0.98, 0.62, 0.95);                                              // chest
      ball(root, 0.5, "#1c1c1c", -0.28, 1.12, -0.2, 0.7); ball(root, 0.3, "#1c1c1c", 0.34, 1.0, -0.5, 0.7);   // black patches
      cyl(root, 0.55, 0.42, 0.5, fur, 0, 1.4, 0.95, "round").rotation.x = -0.5;               // neck
      const head = ball(root, 0.74, fur, 0, 1.62, 1.18);
      const muzzle = ball(root, 0.5, fur, 0, 1.48, 1.62, 0.55); muzzle.scaling.z = 1.7;      // long terrier muzzle
      ball(root, 0.2, "#111111", 0, 1.56, 2.02, 0.8);                                         // nose
      ball(root, 0.2, "#f08a8a", 0, 1.34, 1.74, 0.4, null);                                   // tongue
      ball(root, 0.3, shade, 0, 1.32, 1.86, 0.8, null);                                       // beard
      for (const sx of [-1, 1]) {
        ball(root, 0.13, "#000000", sx * 0.2, 1.74, 1.55, 1, null); ball(root, 0.04, "#ffffff", sx * 0.2 + 0.03, 1.78, 1.62, 1, null);   // eyes
        const brow = ball(root, 0.2, shade, sx * 0.2, 1.88, 1.52, 0.5, null); brow.rotation.z = sx * 0.3;                              // brow tufts
        const ear = ball(root, 0.34, "#c9c4b6", sx * 0.4, 1.84, 1.05, 1.5); ear.rotation.z = sx * 0.7; ear.scaling.z = 0.5;           // folded ears
      }
      for (const [sx, sz, front] of [[-1, 0.72, 1], [1, 0.72, 1], [-1, -0.62, 0], [1, -0.62, 0]]) {
        cyl(root, 0.62, 0.17, 0.2, fur, sx * 0.3, 0.34, sz, "round");                          // legs
        ball(root, 0.26, fur, sx * 0.3, 0.06, sz + 0.06, 0.6);                                // paws
      }
      cyl(root, 0.1, 0.52, 0.52, "#c0392b", 0, 1.22, 0.98, "round").rotation.x = -0.5;         // collar
      ball(root, 0.14, "#e8c04a", 0, 1.0, 1.15, 1, null);                                      // tag
      for (const [x, y, z] of [[0, 1.52, 0.1], [0.2, 1.46, -0.45], [-0.2, 1.42, 0.5], [0, 1.4, -0.85]]) ball(root, 0.3, fur, x, y, z, 0.7, null);   // scruffy tufts
      const tailPivot = new TransformNode("tail", scene); tailPivot.parent = root; tailPivot.position.set(0, 1.18, -0.95);
      const tail = cyl(tailPivot, 0.75, 0.07, 0.15, fur, 0, 0.36, 0, "round"); tail.rotation.x = -0.15;
      ball(tailPivot, 0.2, shade, 0, 0.78, 0, 1, null);
      const a = { root, headY: 2.2, baseY: 0, phase: Math.random() * 6, tail: tailPivot };
      actors[name] = a; return a;
    });
    const face = (a, x, y, z, ry) => { a.root.position.set(x, y, z); a.root.rotation.y = ry; a.baseY = y; return a; };

    // ---------------------------------------------------------------- scenery builders
    const lamp = (x, z) => { const g = new TransformNode("lamp", scene); g.parent = pageRoot; g.position.set(x, 0, z); cyl(g, 6, 0.18, 0.3, "#1a1a22", 0, 3, 0); const bulb = ball(g, 0.9, "#ffe27a", 0, 6.2, 0, 1, "round"); bulb.material = flat("#ffe27a"); return g; };
    const checker = () => { const t = new DynamicTexture("checker", { width: 512, height: 512 }, scene, false); const g = t.getContext(); for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) { g.fillStyle = (i + j) % 2 ? "#e9dfc7" : "#6e6a5e"; g.fillRect(i * 64, j * 64, 64, 64); } t.update(); return t; };
    const floor = (w, d, color, tex) => { const g = MeshBuilder.CreateGround("floor", { width: w, height: d }, scene); g.parent = pageRoot; g.isPickable = false; const m = new StandardMaterial("floorM", scene); m.disableLighting = true; m.diffuseColor = Color3.Black(); if (tex) { m.emissiveTexture = tex; } else m.emissiveColor = hex(color); g.material = m; return g; };

    const scenes = {
      street() {
        scene.clearColor = Color4.FromHexString("#0b1030ff");
        floor(60, 50, "#2c3252");
        box(pageRoot, 14, 9, 6, "#e7dcc0", 0, 4.6, -8);                                         // museum facade
        box(pageRoot, 15.2, 0.7, 7, "#c9bd9d", 0, 9.4, -8);
        const roof = cyl(pageRoot, 15.2, 6, 6, "#8a4b3a", 0, 11.6, -8, "edge", 3); roof.rotation.z = Math.PI / 2; roof.scaling.set(0.55, 1, 1.1);   // gabled roof: triangular prism along X
        for (let i = -2; i <= 2; i++) cyl(pageRoot, 7.4, 0.9, 0.9, "#f4ecd6", i * 2.6, 3.9, -4.8, "round");   // columns
        box(pageRoot, 13, 0.6, 2.4, "#b9ad8c", 0, 0.5, -4.2); box(pageRoot, 12, 0.4, 1.6, "#a69a7b", 0, 0.9, -3.4);   // steps
        for (const x of [-4.8, -1.6, 1.6, 4.8]) { box(pageRoot, 1.7, 2.6, 0.12, "#ffd34a", x, 6.6, -4.9, "edge"); }       // lit windows
        box(pageRoot, 1.9, 3.2, 0.14, "#2a1d16", 0, 2.6, -4.88);                                                           // door
        lamp(-8, 2); lamp(9, 0); lamp(-3, 9);
        const moon = ball(pageRoot, 3.4, "#fff3c4", -14, 17, -20, 1, "round"); moon.material = flat("#fff3c4");
        for (let i = 0; i < 160; i++) { const d = MeshBuilder.CreateBox("rain", { width: 0.04, height: 0.9, depth: 0.04 }, scene); d.parent = pageRoot; d.material = flat("#9fb6ff", 0.7); d.isPickable = false; d.position.set((Math.random() - 0.5) * 40, Math.random() * 22, Math.random() * 24 - 6); rain.push({ mesh: d }); }
        const rex = makeHuman("rex", { coat: "#2f6fb5", pants: "#c9b27a", hair: "#e08a2b", scarf: "#d63a2f" }); face(rex, -4.5, 0, 6, 0.5);
        const snap = makeDog("snap"); face(snap, -2.6, 0, 6.6, 0.2);
      },
      hall() {
        scene.clearColor = Color4.FromHexString("#1a1424ff");
        floor(40, 30, "#888", checker());
        box(pageRoot, 40, 12, 0.6, "#cdbf9a", 0, 6, -10);                                      // back wall
        box(pageRoot, 0.6, 12, 30, "#c3b48c", -16, 6, 0); box(pageRoot, 0.6, 12, 30, "#c3b48c", 16, 6, 0);
        for (const x of [-9, 9]) { box(pageRoot, 4, 3, 0.2, "#6b4a2b", x, 6.5, -9.6); box(pageRoot, 3.4, 2.4, 0.22, ["#2e5d8a", "#8a3a2e"][x < 0 ? 0 : 1], x, 6.5, -9.5, "edge"); }   // paintings
        box(pageRoot, 4, 1.6, 4, "#6f5a3e", 0, 0.8, -4);                                      // pedestal
        box(pageRoot, 3.4, 2.4, 3.4, "#bfe6f2", 0, 2.8, -4, "edge", 0.28);                    // glass case
        box(pageRoot, 1.6, 0.25, 1.6, "#a0182a", 0, 1.75, -4, "edge");                          // empty velvet cushion
        // the glass lies OUTSIDE the case -> smashed from the inside
        const glassPos = [[-2.6, 0.12, -1.2], [-1.4, 0.12, -0.6], [-3.2, 0.12, -2.4], [2.2, 0.12, -1.0], [1.4, 0.12, -0.2]];
        const glass = new TransformNode("glassShards", scene); glass.parent = pageRoot;
        for (const [x, y, z] of glassPos) { const s = box(glass, 0.6, 0.06, 0.4, "#dff6ff", x, y, z, "edge", 0.85); s.rotation.y = x + z; }
        glass.position.set(0, 0, 0); registerHotspot("glass", glass, 3.2, [0, 0.4, -1.2]);
        // zig-zag muddy prints leading to the door
        const prints = new TransformNode("prints", scene); prints.parent = pageRoot;
        for (let i = 0; i < 6; i++) { const f = box(prints, 0.55, 0.05, 1.0, "#5a3b22", 5 + i * 1.3 - 4, 0.1, 2.5 + (i % 2 ? 0.5 : -0.5) - i * 0.35, "edge"); f.rotation.y = 0.5 * (i % 2 ? 1 : -1); box(prints, 0.5, 0.06, 0.12, "#2a1a10", 5 + i * 1.3 - 4, 0.14, 2.5 + (i % 2 ? 0.5 : -0.5) - i * 0.35, "none"); }
        registerHotspot("prints", prints, 3.4, [2.5, 0.4, 1.5]);
        // dropped ticket stub
        const ticket = new TransformNode("ticket", scene); ticket.parent = pageRoot; ticket.position.set(8.6, 0, 4.2);
        const tk = box(ticket, 0.9, 0.04, 0.5, "#fff8e1", 0, 0.12, 0, "edge"); tk.rotation.y = 0.6; box(ticket, 0.9, 0.05, 0.12, "#d63a2f", 0, 0.13, 0.12, "none").rotation.y = 0.6;
        registerHotspot("ticket", ticket, 1.6, [0, 0.4, 0]);
        box(pageRoot, 2.6, 5.5, 0.3, "#2a1d16", 13.5, 2.8, -9.4);                              // exit door
        const rex = makeHuman("rex", { coat: "#2f6fb5", pants: "#c9b27a", hair: "#e08a2b", scarf: "#d63a2f" }); face(rex, -8.5, 0, 4, 0.6);
        const snap = makeDog("snap"); face(snap, -6.5, 0, 4.6, 0.9);
      },
      cafe() {
        scene.clearColor = Color4.FromHexString("#241a12ff");
        floor(40, 30, "#5b4636");
        box(pageRoot, 40, 12, 0.6, "#8c6a4a", 0, 6, -10);
        box(pageRoot, 7, 4, 0.3, "#9fd4ff", -9, 6.5, -9.6, "edge", 0.7); box(pageRoot, 14, 1.5, 3, "#4a2f1d", 10, 0.75, -7);   // window + counter
        for (const x of [5, 8, 11, 14]) cyl(pageRoot, 1.5, 0.7, 0.9, "#c0392b", x, 1.9, -4.8, "round");                         // stools
        box(pageRoot, 2.4, 0.2, 2.4, "#f0e6d0", -14, 1.8, -2, "edge"); cyl(pageRoot, 1.8, 0.3, 0.5, "#333", -14, 0.9, -2);       // table
        const sign = box(pageRoot, 7, 1.4, 0.3, "#d63a2f", 10, 9, -9.6); sign.name = "sign";
        const curator = makeHuman("curator", { coat: "#3b8a5a", pants: "#4a4a4a", whiteHair: true, glasses: true }); face(curator, -5, 0, 0, 0);
        const guard = makeHuman("guard", { coat: "#1f2c57", pants: "#1f2c57", hat: "cap" }); face(guard, 0, 0, 0, 0);
        const dealer = makeHuman("dealer", { coat: "#6a2c91", pants: "#222", hat: "bowler", shoes: "#4a2f1d" }); face(dealer, 5, 0, 0, 0);
        // the tell-tale: zig-zag harbour mud on the dealer's boots, and a cafe stub in his pocket
        box(dealer.root, 0.5, 0.06, 0.7, "#5a3b22", -0.2, 0.2, 0.1, "none"); box(dealer.root, 0.5, 0.06, 0.7, "#5a3b22", 0.2, 0.2, 0.1, "none");
        box(dealer.root, 0.42, 0.04, 0.22, "#fff8e1", 0.32, 1.7, 0.52, "edge");
        dealer.hands = { visible: false };
        for (const [id, a] of [["curator", curator], ["guard", guard], ["dealer", dealer]]) {
          const hit = MeshBuilder.CreateBox(`hit-${id}`, { width: 2.2, height: 4.2, depth: 1.6 }, scene); hit.parent = pageRoot; hit.position.set(a.root.position.x, 2.1, 0); hit.visibility = 0; hit.isPickable = true;
          wire(hit, id, "suspect"); hotspots[id] = { mesh: hit, found: false, phase: 0, kind: "suspect" };
        }
        const rex = makeHuman("rex", { coat: "#2f6fb5", pants: "#c9b27a", hair: "#e08a2b", scarf: "#d63a2f" }); face(rex, -10.5, 0, 6, 0.5);
        const snap = makeDog("snap"); face(snap, -8.3, 0, 6.6, 0.3);
      },
      accuse() {
        scene.clearColor = Color4.FromHexString("#1b1030ff");
        floor(40, 30, "#3a2d52");
        box(pageRoot, 40, 12, 0.6, "#53407a", 0, 6, -10);
        const stage = cyl(pageRoot, 0.6, 14, 14, "#2a2040", 0, 0.3, 2, "round", 40);
        const curator = makeHuman("curator", { coat: "#3b8a5a", pants: "#4a4a4a", whiteHair: true, glasses: true }); face(curator, -5, 0.6, 1, 0);
        const guard = makeHuman("guard", { coat: "#1f2c57", pants: "#1f2c57", hat: "cap" }); face(guard, 0, 0.6, 1, 0);
        const dealer = makeHuman("dealer", { coat: "#6a2c91", pants: "#222", hat: "bowler", shoes: "#4a2f1d" }); face(dealer, 5, 0.6, 1, 0);
        const rex = makeHuman("rex", { coat: "#2f6fb5", pants: "#c9b27a", hair: "#e08a2b", scarf: "#d63a2f" }); face(rex, -9, 0, 8, 0.7);
        const snap = makeDog("snap"); face(snap, -7, 0, 8.6, 0.6);
        for (const [id, a] of [["curator", curator], ["guard", guard], ["dealer", dealer]]) {
          const hit = MeshBuilder.CreateBox(`hit-${id}`, { width: 2.2, height: 4.2, depth: 1.6 }, scene); hit.parent = pageRoot; hit.position.set(a.root.position.x, 2.7, 1); hit.visibility = 0; hit.isPickable = true;
          wire(hit, id, "accuse"); hotspots[id] = { mesh: hit, found: false, phase: 0, kind: "accuse" };
        }
      },
      roof() {
        scene.clearColor = Color4.FromHexString("#0a0e2aff");
        const slab = box(pageRoot, 60, 0.8, 5, "#4a4f6a", 0, -0.4, 0);                                   // the roof edge they run along
        for (let i = -4; i <= 4; i++) { const h = 7 + ((i * 37) % 5); box(pageRoot, 4, h, 4, ["#2a3358", "#363f6b", "#232a4a"][Math.abs(i) % 3], i * 7, -h / 2 - 1, 14); for (let w = 0; w < 4; w++) box(pageRoot, 0.7, 0.9, 0.1, Math.random() > 0.4 ? "#ffd34a" : "#1a2040", i * 7 - 1 + (w % 2) * 2, -3 - Math.floor(w / 2) * 2, 11.9, "none"); }
        for (const x of [-18, -4, 12, 26]) box(pageRoot, 1.6, 3.2, 1.6, "#6a4a3a", x, 1.6, -1.2);          // chimneys
        const moon = ball(pageRoot, 4, "#fff3c4", 12, 16, 24, 1, "round"); moon.material = flat("#fff3c4");
        const dealer = makeHuman("dealer", { coat: "#6a2c91", pants: "#222", hat: "bowler", shoes: "#4a2f1d" }); face(dealer, -14, 0, 0, Math.PI / 2);
        box(dealer.root, 0.9, 0.7, 0.3, "#8b5a2b", 0.9, 1.4, 0.3, "edge");                                // the briefcase
        ball(dealer.root, 0.5, "#2ecc71", 0.9, 1.9, 0.3, 1, null).material = flat("#2ecc71");              // the emerald peeking out
        const snap = makeDog("snap"); face(snap, -20, 0, 0, Math.PI / 2);
        const rex = makeHuman("rex", { coat: "#2f6fb5", pants: "#c9b27a", hair: "#e08a2b", scarf: "#d63a2f" }); face(rex, -23, 0, 0, Math.PI / 2);
      },
      end() {
        scene.clearColor = Color4.FromHexString("#102a3cff");
        floor(40, 30, "#2b4a63");
        const tex = new DynamicTexture("endTex", { width: 1024, height: 512 }, scene, false); const g = tex.getContext();
        g.fillStyle = "#fff3c4"; g.fillRect(0, 0, 1024, 512); g.strokeStyle = "#000"; g.lineWidth = 16; g.strokeRect(8, 8, 1008, 496);
        g.fillStyle = "#d63a2f"; g.font = "bold 150px Georgia"; g.textAlign = "center"; g.fillText("CASE CLOSED", 512, 250);
        g.fillStyle = "#222"; g.font = "italic 54px Georgia"; g.fillText("Rex & Snap return in...", 512, 350); g.fillText("The Secret of the Harbour Lights", 512, 420); tex.update();
        const poster = MeshBuilder.CreatePlane("poster", { width: 16, height: 8 }, scene); poster.parent = pageRoot; poster.position.set(0, 7, -8); poster.isPickable = false;
        const pm = new StandardMaterial("posterM", scene); pm.disableLighting = true; pm.emissiveTexture = tex; pm.diffuseColor = Color3.Black(); poster.material = pm; inkBox(poster, 6);
        const gem = MeshBuilder.CreatePolyhedron("emerald", { type: 1, size: 0.9 }, scene); gem.parent = pageRoot; gem.position.set(0, 3, 4); gem.material = flat("#2ecc71"); inkRound(gem, 0.06); gem.isPickable = false;
        const rex = makeHuman("rex", { coat: "#2f6fb5", pants: "#c9b27a", hair: "#e08a2b", scarf: "#d63a2f" }); face(rex, -3, 0, 4, 0.5);
        const snap = makeDog("snap"); face(snap, 3, 0, 4.6, -0.5);
        const dealer = makeHuman("dealer", { coat: "#6a2c91", pants: "#222", hat: "bowler", shoes: "#4a2f1d" }); face(dealer, 9, 0, 1, -0.9);
      },
    };

    // ---------------------------------------------------------------- hotspots and picking
    function wire(mesh, id, kind) {
      mesh.actionManager = new ActionManager(scene);
      mesh.actionManager.registerAction(new ExecuteCodeAction(ActionManager.OnPointerOverTrigger, () => { rig.hover = id; ctx.emitEvent("interaction.hover", { entityId: id, state: "enter" }); ctx.scheduler.invalidate(); }));
      mesh.actionManager.registerAction(new ExecuteCodeAction(ActionManager.OnPointerOutTrigger, () => { if (rig.hover === id) rig.hover = null; ctx.scheduler.invalidate(); }));
      mesh.actionManager.registerAction(new ExecuteCodeAction(ActionManager.OnPickTrigger, () => {
        ctx.emitEvent("interaction.select", { entityId: id });          // the user clicked this
        if (kind === "clue") inspect(id); else if (kind === "suspect") question(id); else if (kind === "accuse") accuse(id);
      }));
    }
    function registerHotspot(id, node, size, offset) {
      // an invisible, generously sized pick volume around a clue; the visible clue meshes stay non-pickable
      const hit = MeshBuilder.CreateBox(`hit-${id}`, { width: size, height: 1.6, depth: size }, scene);
      hit.parent = pageRoot; hit.position.set(node.position.x + offset[0], offset[1], node.position.z + offset[2] - (id === "glass" ? 0 : 0)); hit.visibility = 0; hit.isPickable = true;
      if (id === "prints") hit.position.set(2.2, 0.4, 1.2);
      if (id === "glass") hit.position.set(-0.3, 0.4, -1.3);
      if (id === "ticket") hit.position.set(8.6, 0.4, 4.2);
      wire(hit, id, "clue");
      const halo = MeshBuilder.CreateTorus(`halo-${id}`, { diameter: size * 0.9, thickness: 0.12, tessellation: 32 }, scene);
      halo.parent = pageRoot; halo.position.set(hit.position.x, 0.25, hit.position.z); halo.material = flat("#ffd21f"); halo.isPickable = false; halo.scaling.set(1, 0.4, 1);
      hotspots[id] = { mesh: hit, halo, found: false, phase: Math.random() * 6, kind: "clue" };
    }

    // ---------------------------------------------------------------- story state
    const story = { page: 0, clues: [], questioned: [], wrong: 0, solved: false, culprit: "dealer" };
    const CLUES = {
      glass: { title: "Broken glass", note: "The glass lies OUTSIDE the case - it was smashed from the inside to fake a break-in.", line: "Look, Snap - the shards are on the outside. Nobody broke IN. Someone broke it from the inside!" },
      prints: { title: "Muddy footprints", note: "Harbour-mud prints with a zig-zag sole, size 11, heading for the exit.", line: "Zig-zag soles and harbour mud. These aren't the curator's polished shoes." },
      ticket: { title: "Cafe ticket stub", note: "A stub from the Harbour Cafe, stamped 11:40 pm.", line: "A ticket from the Harbour Cafe, 11:40 pm. Our thief likes his coffee." },
    };
    const SUSPECTS = {
      curator: { name: "Curator Dupont", line: "Good heavens! I was in my office all night. Shoes? Spotless, as always.", rex: "Spotless shoes... and not a speck of mud.", note: "Curator: spotless shoes, no mud." },
      guard: { name: "Guard Brisk", line: "I patrol in rubber soles, lad. I heard a crash at 11:40 and ran straight to the hall.", rex: "Rubber soles leave no zig-zag.", note: "Guard: rubber soles, ran to the hall." },
      dealer: { name: "Mr. Valmont, antiques", line: "Me?! I was at home all evening. I never went near that cafe!", rex: "Funny, Mr. Valmont... your boots are covered in harbour mud, with a zig-zag sole. And is that a cafe stub in your pocket?", note: "Valmont: zig-zag muddy boots, cafe stub in pocket, lies about the cafe." },
    };
    const PAGES = [
      { id: "street", scene: "street", title: "I. Midnight on Maple Street", caption: "Rain on the cobbles. A light still burns in the museum...", cam: { pos: [-10, 5.5, 20], target: [-1, 4, 0] },
        balloons: [{ who: "rex", text: "Strange, Snap. The museum should be dark by now.", dy: -10 }, { who: "snap", text: "Woof!", dx: 70, dy: 20 }] },
      { id: "hall", scene: "hall", title: "II. The Empty Case", caption: "The Maple Street Emerald has vanished. Click the glowing clues - find at least two.", cam: { pos: [-6, 9, 20], target: [1, 1.5, -2] },
        balloons: [{ who: "rex", text: "The Emerald is gone! Let's look for clues...", dy: -10 }] },
      { id: "cafe", scene: "cafe", title: "III. Three Suspects", caption: "The Harbour Cafe. Three people had access to the museum. Click each to question them.", cam: { pos: [0, 5, 22], target: [0, 2.4, 0] }, balloons: [] },
      { id: "accuse", scene: "accuse", title: "IV. The Accusation", caption: "Who stole the Emerald? Click your culprit (or press 1, 2 or 3).", cam: { pos: [0, 4.5, 20], target: [0, 2.4, 1] }, balloons: [{ who: "rex", text: "I know who took it...", dy: -10 }] },
      { id: "roof", scene: "roof", title: "V. Rooftops!", caption: "Valmont bolts across the rooftops, the Emerald in his briefcase!", cam: { pos: [-12, 4, -17], target: [-14, 2.4, 0] }, chase: true, balloons: [{ who: "rex", text: "Stop right there!", dy: -10 }, { who: "snap", text: "GRRR-WOOF!", dx: 40, dy: 20 }] },
      { id: "end", scene: "end", title: "VI. Case Closed", caption: "Snap tackles the thief and the Emerald is safe. Another case solved by Rex & Snap!", cam: { pos: [0, 5, 20], target: [0, 3, 2] },
        balloons: [{ who: "rex", text: "Elementary, my dear Snap!", dy: -10 }, { who: "dealer", text: "Curse that dog!", dy: -6 }] },
    ];

    // ---------------------------------------------------------------- DOM: comic frame, captions, balloons, notebook
    const ui = document.createElement("div");
    ui.id = "comic-ui";
    ui.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483000;font-family:'Comic Sans MS','Bangers',cursive,sans-serif;user-select:none";
    ui.innerHTML = `
      <style>
        #comic-ui .frame{position:absolute;inset:10px;border:6px solid #111;border-radius:6px;box-shadow:0 0 0 6px #f6f0dc inset}
        #comic-ui .title{position:absolute;left:28px;top:24px;background:#ffd21f;color:#111;border:4px solid #111;padding:6px 14px;font-weight:800;font-size:20px;transform:rotate(-1.2deg);box-shadow:4px 4px 0 #111}
        #comic-ui .caption{position:absolute;left:28px;bottom:28px;max-width:46vw;background:#fff3c4;color:#111;border:4px solid #111;padding:10px 16px;font-size:17px;font-style:italic;box-shadow:5px 5px 0 #111}
        #comic-ui .balloon{position:absolute;display:none;transform:translate(-50%,-100%);max-width:270px;background:#fff;color:#111;border:3px solid #111;border-radius:22px;padding:9px 14px;font-size:15px;line-height:1.25;text-align:center;box-shadow:3px 3px 0 rgba(0,0,0,.35)}
        #comic-ui .balloon:after{content:"";position:absolute;left:50%;bottom:-16px;margin-left:-9px;border:9px solid transparent;border-top:16px solid #111}
        #comic-ui .balloon:before{content:"";position:absolute;left:50%;bottom:-11px;margin-left:-7px;border:7px solid transparent;border-top:13px solid #fff;z-index:2}
        #comic-ui .book{position:absolute;right:28px;top:24px;width:290px;background:#f4ead0;color:#222;border:4px solid #111;padding:8px 12px;font-size:13px;box-shadow:4px 4px 0 #111}
        #comic-ui .book b{display:block;font-size:15px;margin-bottom:4px}
        #comic-ui .nav{position:absolute;right:28px;bottom:28px;display:flex;gap:10px;pointer-events:auto}
        #comic-ui button{font:700 16px 'Comic Sans MS',cursive;background:#ffd21f;border:4px solid #111;padding:8px 16px;cursor:pointer;box-shadow:4px 4px 0 #111;color:#111}
        #comic-ui button:disabled{opacity:.4;cursor:default}
        #comic-ui button:active{transform:translate(3px,3px);box-shadow:1px 1px 0 #111}
        #comic-ui .hint{position:absolute;left:50%;bottom:92px;transform:translateX(-50%);font-size:14px;color:#ffd21f;text-shadow:0 0 6px #000}
        #comic-ui .flash{position:absolute;inset:0;background:#fff;opacity:0;transition:opacity .35s}
        #comic-ui .fx{position:absolute;transform:translate(-50%,-50%) rotate(var(--r,0deg));padding:26px 34px;background:var(--c,#ffd21f);color:#111;font:900 32px 'Bangers','Comic Sans MS',cursive;letter-spacing:.04em;text-shadow:2px 2px 0 #fff;clip-path:polygon(50% 0%,61% 20%,82% 10%,78% 33%,100% 38%,82% 55%,95% 78%,70% 72%,62% 100%,50% 80%,38% 100%,30% 72%,5% 78%,18% 55%,0% 38%,22% 33%,18% 10%,39% 20%);animation:fxpop 1.25s ease-out forwards;white-space:nowrap}
        @keyframes fxpop{0%{transform:translate(-50%,-50%) rotate(var(--r,0deg)) scale(.15);opacity:0}14%{transform:translate(-50%,-50%) rotate(var(--r,0deg)) scale(1.3);opacity:1}28%{transform:translate(-50%,-50%) rotate(var(--r,0deg)) scale(1)}80%{opacity:1}100%{transform:translate(-50%,-80%) rotate(var(--r,0deg)) scale(1.05);opacity:0}}
        #comic-ui .pick{position:absolute;left:50%;top:80px;transform:translateX(-50%);display:flex;gap:12px;pointer-events:auto}
      </style>
      <div class="frame"></div><div class="flash"></div>
      <div class="title"></div><div class="caption"></div>
      <div class="book"><b>Rex's notebook</b><div class="notes">No clues yet.</div></div>
      <div class="hint"></div>
      <div class="pick"></div>
      <div class="nav"><button class="mute" title="Sound on/off (M)">&#128266;</button><button class="prev">&#9664; Back</button><button class="next">Next panel &#9654;</button></div>`;
    document.body.appendChild(ui);
    this._ui = ui;
    // Overlay mode: the comic is a centered card floating over the REAL desktop (the rest of the overlay is
    // transparent and click-through). Window modes keep the full-window layout.
    const canvasEl = document.getElementById("renderCanvas");
    const layoutCard = () => {
      if (!ctx.isOverlay) return;
      const iw = window.innerWidth, ih = window.innerHeight;
      const w = Math.round(Math.min(1180, iw * 0.74, (ih * 0.82) * 1.6)), h = Math.round(w / 1.6);
      const left = Math.round((iw - w) / 2), top = Math.round((ih - h) / 2);
      for (const el of [canvasEl, ui]) { el.style.position = "fixed"; el.style.left = `${left}px`; el.style.top = `${top}px`; el.style.width = `${w}px`; el.style.height = `${h}px`; el.style.right = "auto"; el.style.bottom = "auto"; }
      canvasEl.style.borderRadius = "10px"; canvasEl.style.boxShadow = "0 18px 60px rgba(0,0,0,.65)"; ui.style.borderRadius = "10px"; ui.style.overflow = "hidden";
      scene.getEngine().resize();
      try { ctx.surface.setInputMode("regions"); ctx.surface.setInteractiveRegions([{ x: left, y: top, width: w, height: h }]); } catch (_) { /* surface control unavailable */ }
      this._card = { left, top, width: w, height: h };
    };
    layoutCard(); window.addEventListener("resize", layoutCard); this._layout = layoutCard;
    const $ = (q) => ui.querySelector(q);

    const rig = { scene, cam: scene.activeCamera, B, goal: { pos: new Vector3(0, 5, 20), target: new Vector3(0, 2, 0) }, actors, balloons, rain, hotspots, chase: { active: false, u: 0, seconds: 7, done: false }, hover: null, camSpeed: 2.4, particles: [], shake: 0, confetti: false, canvasEl };
    ctx.comicRig = rig;
    const cam = scene.activeCamera;
    cam.inputs?.clear?.(); cam.lowerRadiusLimit = 0.01; cam.lowerBetaLimit = 0.001; cam.upperBetaLimit = Math.PI - 0.001; cam.minZ = 0.3; cam.maxZ = 400; cam.fov = 0.8;

    const say = (who, text, opts = {}) => {   // spawn a balloon now (used for reactions); replaces the same speaker's previous reaction
      for (let i = balloons.length - 1; i >= 0; i--) if (balloons[i].reaction && balloons[i].who === who) { balloons[i].el.remove(); balloons.splice(i, 1); }
      const el = document.createElement("div"); el.className = "balloon"; el.textContent = text; ui.appendChild(el);
      balloons.push({ who, el, dx: opts.dx || 0, dy: opts.dy ?? -10, reaction: true });
    };
    const clearBalloons = () => { for (const b of balloons) b.el.remove(); balloons.length = 0; };
    const renderNotes = () => {
      const lines = [...story.clues.map((c) => `&#128269; <b style="display:inline">${CLUES[c].title}:</b> ${CLUES[c].note}`), ...story.questioned.map((s) => `&#128172; ${SUSPECTS[s].note}`)];
      $(".notes").innerHTML = lines.length ? lines.map((l) => `<div style="margin:4px 0">${l}</div>`).join("") : "No clues yet.";
    };
    const emit = (kind, detail) => ctx.emitEvent(`comic.${kind}`, detail);

    // ---------------------------------------------------------------- sound (synthesized, see scripts/generate-comic-sounds.py)
    const sndBase = (ctx.moduleRegistry && ctx.moduleRegistry.projectPath) || "";
    const audioLog = []; let muted = false;
    const cue = (name, volume = 0.6, loop = false) => {   // every cue is logged so an agent/test can confirm what played
      audioLog.push({ cue: name, at: Date.now() }); if (audioLog.length > 40) audioLog.shift();
      try { ctx.audio.play(name, { url: `${sndBase}/assets/sounds/${name}.wav`, volume, loop }); } catch (err) { emit("audio.error", { cue: name, message: String(err && err.message || err) }); }
    };
    const stopCue = (name) => { try { ctx.audio.stop(name); } catch (_) { /* not playing */ } };
    const setMuted = (m) => { muted = !!m; if (muted) ctx.audio.mute(); else ctx.audio.unmute(); $(".mute").innerHTML = muted ? "&#128263;" : "&#128266;"; emit("audio.mute", { muted }); return { ok: true, muted }; };
    const timers = []; const later = (fn, ms) => { timers.push(setTimeout(fn, ms)); };
    const clearTimers = () => { while (timers.length) clearTimeout(timers.pop()); };

    // ---------------------------------------------------------------- effects: onomatopoeia, sparkles, shake, lightning
    const project = (v) => { const eng = scene.getEngine(), w = eng.getRenderWidth(), h = eng.getRenderHeight(); const q = Vector3.Project(v, B.Matrix.Identity(), scene.getTransformMatrix(), cam.viewport.toGlobal(w, h)); const r = canvasEl.getBoundingClientRect(), k = r.width / w; return { x: r.left + q.x * k, y: r.top + q.y * k, ok: q.z > 0 && q.z < 1 }; };
    const fx = (text, target, color = "#ffd21f") => {
      const pos = typeof target === "string" ? (actors[target] ? actors[target].root.getAbsolutePosition().add(new Vector3(1.8, actors[target].headY + 0.3, 0)) : new Vector3(0, 3, 0)) : target;
      const sp = project(pos); if (!sp.ok) return;
      const el = document.createElement("div"); el.className = "fx"; el.textContent = text;
      const cr = canvasEl.getBoundingClientRect(); el.style.left = `${Math.max(cr.left + 120, Math.min(cr.right - 120, sp.x)) - cr.left}px`; el.style.top = `${Math.max(cr.top + 110, sp.y) - cr.top}px`;
      el.style.setProperty("--c", color); el.style.setProperty("--r", `${(Math.random() * 24 - 12).toFixed(0)}deg`);
      ui.appendChild(el); setTimeout(() => el.remove(), 1300);
      emit("fx", { text });
    };
    const sparkle = (pos, color = "#ffd21f", count = 16) => {
      for (let i = 0; i < count; i++) {
        const m = MeshBuilder.CreatePolyhedron("spark", { type: 1, size: 0.16 + Math.random() * 0.12 }, scene);
        m.material = flat(color); m.isPickable = false; m.position.copyFrom(pos); if (pageRoot) m.parent = pageRoot;
        rig.particles.push({ mesh: m, vel: new Vector3((Math.random() - 0.5) * 9, 2 + Math.random() * 7, (Math.random() - 0.5) * 9), life: 0.9 + Math.random() * 0.5, life0: 1.2, spin: Math.random() * 8, g: 12 });
      }
    };
    const shake = (amount) => { rig.shake = Math.max(rig.shake || 0, amount); };
    const lightning = () => { const f = $(".flash"); f.style.transition = "none"; f.style.opacity = "0.95"; setTimeout(() => { f.style.transition = "opacity .5s"; f.style.opacity = "0"; }, 70); later(() => { cue("thunder", 0.7); shake(0.35); }, 450); emit("fx", { text: "lightning" }); };
    const thunderLoop = () => later(() => { if (pageId() === "street") { lightning(); thunderLoop(); } }, 9000 + Math.random() * 6000);
    const ambienceForPage = () => {
      if (!rig.noirOn) { rig.noirOn = true; cue("noir", 0.15, true); }
      const id = pageId();
      if (id === "street" || id === "roof") cue("rain", id === "street" ? 0.38 : 0.24, true); else stopCue("rain");
      if (id === "roof") cue("run", 0.45, true); else stopCue("run");
    };
    const unlockAudio = () => { if (!rig.audioUnlocked) { rig.audioUnlocked = true; rig.noirOn = false; ambienceForPage(); } };
    window.addEventListener("pointerdown", unlockAudio, { once: false }); window.addEventListener("keydown", unlockAudio);
    this._unlock = unlockAudio;

    // ---------------------------------------------------------------- story actions (shared by clicks, keys and agent capabilities)
    const pageId = () => PAGES[story.page].id;
    const ready = () => {
      const id = pageId();
      if (id === "hall") return story.clues.length >= 2;
      if (id === "cafe") return story.questioned.length >= 2;
      if (id === "accuse") return story.solved;
      if (id === "roof") return rig.chase.done;
      return true;
    };
    const hintFor = () => {
      const id = pageId();
      if (id === "hall") return story.clues.length >= 2 ? "" : `Find clues: ${story.clues.length}/3 (need 2)`;
      if (id === "cafe") return story.questioned.length >= 2 ? "" : `Question suspects: ${story.questioned.length}/3 (need 2)`;
      if (id === "accuse") return story.solved ? "" : (story.wrong ? "Not him! Check your notebook and try again." : "Choose the culprit.");
      if (id === "roof") return rig.chase.done ? "" : "The chase is on...";
      return "";
    };
    const refreshNav = () => {
      $(".next").disabled = !ready() || story.page >= PAGES.length - 1;
      $(".next").innerHTML = story.page >= PAGES.length - 2 && ready() ? "Finish &#9654;" : "Next panel &#9654;";
      $(".prev").disabled = story.page === 0;
      $(".hint").textContent = hintFor();
      for (const id in hotspots) { const h = hotspots[id]; if (h.kind === "clue" && h.halo) h.halo.setEnabled(!h.found); }
    };
    const buildPicker = () => {
      const pick = $(".pick"); pick.innerHTML = "";
      if (pageId() !== "cafe" && pageId() !== "accuse") return;
      ["curator", "guard", "dealer"].forEach((id, i) => {
        const b = document.createElement("button"); b.textContent = `${i + 1}. ${SUSPECTS[id].name}`;
        b.onclick = () => (pageId() === "cafe" ? question(id) : accuse(id)); pick.appendChild(b);
      });
    };
    const showPage = (i) => {
      story.page = Math.max(0, Math.min(PAGES.length - 1, i));
      const p = PAGES[story.page];
      const flash = $(".flash"); flash.style.opacity = "0.9"; setTimeout(() => { flash.style.opacity = "0"; }, 60);
      clearBalloons(); clearTimers();
      for (const pt of rig.particles) pt.mesh.dispose(); rig.particles.length = 0;
      if (pageRoot) pageRoot.dispose();
      for (const k in actors) delete actors[k];
      for (const k in hotspots) delete hotspots[k];
      rain.length = 0;
      pageRoot = new TransformNode("pageRoot", scene);
      rig.chase.active = !!p.chase; rig.chase.u = 0; rig.chase.done = false; rig.chase.pounced = false; rig.confetti = p.id === "end"; rig.canvasEl = canvasEl;
      scenes[p.scene]();
      // restore found-state for clues already collected
      for (const c of story.clues) if (hotspots[c]) { hotspots[c].found = true; }
      $(".title").textContent = p.title; $(".caption").textContent = p.caption;
      rig.goal.pos = new Vector3(...p.cam.pos); rig.goal.target = new Vector3(...p.cam.target);
      if (!rig.look) { rig.look = rig.goal.target.clone(); cam.setPosition(rig.goal.pos); }
      for (const b of p.balloons) { const el = document.createElement("div"); el.className = "balloon"; el.textContent = b.text; ui.appendChild(el); balloons.push({ who: b.who, el, dx: b.dx || 0, dy: b.dy ?? -10 }); }
      buildPicker(); renderNotes(); refreshNav();
      cue("whoosh", 0.45); ambienceForPage();
      if (p.id === "street") { later(() => { cue("woof", 0.6); fx("WOOF!", "snap"); }, 1500); later(lightning, 3200); thunderLoop(); }
      if (p.id === "hall") later(() => fx("GASP!", "rex", "#9fd4ff"), 700);
      if (p.id === "roof") { later(() => fx("STOP, THIEF!", "rex", "#ffb347"), 600); }
      if (p.id === "end") { later(() => { cue("fanfare", 0.7); }, 300); rig.shake = 0; }
      emit("page", { index: story.page, id: p.id, title: p.title });
      ctx.scheduler.invalidate();
      return { ok: true, page: story.page, id: p.id };
    };
    const next = () => { if (!ready()) { emit("blocked", { page: pageId(), reason: hintFor() }); cue("buzz", 0.3); return { ok: false, reason: hintFor() }; } return story.page >= PAGES.length - 1 ? { ok: false, reason: "last_page" } : showPage(story.page + 1); };
    const prev = () => showPage(story.page - 1);
    const inspect = (id) => {
      const c = CLUES[id]; const h = hotspots[id];
      if (!c || !h || h.kind !== "clue") return { ok: false, reason: "no_such_clue_here" };
      const first = !story.clues.includes(id);
      if (first) story.clues.push(id);
      h.found = true; h.halo?.setEnabled(false);
      say("rex", c.line, { dy: -10 });
      const hp = h.mesh.getAbsolutePosition().add(new Vector3(0, 1.2, 0));
      cue("ding", 0.7); sparkle(hp, "#ffd21f"); fx(first ? "CLUE!" : "AH YES!", hp, "#ffd21f"); shake(0.06);
      renderNotes(); refreshNav();
      emit("clue.found", { id, title: c.title, first, cluesFound: story.clues.length });
      ctx.scheduler.invalidate();
      return { ok: true, id, first, cluesFound: story.clues.length };
    };
    const question = (id) => {
      const s = SUSPECTS[id];
      if (pageId() !== "cafe" || !s) return { ok: false, reason: "not_in_cafe" };
      const first = !story.questioned.includes(id);
      if (first) story.questioned.push(id);
      say(id, s.line, { dy: -8 }); setTimeout(() => say("rex", s.rex, { dx: -120, dy: -10 }), 1400);
      cue("hmm", 0.6); fx(id === "dealer" ? "GULP!" : "HMM?", id, id === "dealer" ? "#9be564" : "#ffd21f");
      if (id === "dealer") { later(() => { cue("buzz", 0.25); fx("AHA!", "rex", "#7dffa0"); sparkle(actors.dealer.root.getAbsolutePosition().add(new Vector3(0, 3, 0)), "#ff6b6b", 10); }, 1500); }
      renderNotes(); refreshNav();
      emit("suspect.questioned", { id, name: s.name, first, questioned: story.questioned.length });
      ctx.scheduler.invalidate();
      return { ok: true, id, first, questioned: story.questioned.length };
    };
    const accuse = (id) => {
      if (pageId() !== "accuse" || !SUSPECTS[id]) return { ok: false, reason: "not_accusing" };
      const correct = id === story.culprit;
      emit("accusation", { id, name: SUSPECTS[id].name, correct, evidence: story.clues.length + story.questioned.length });
      if (correct) {
        story.solved = true; clearBalloons();
        say("rex", `It was ${SUSPECTS[id].name}! The glass, the zig-zag prints, the cafe stub - it all fits.`, { dy: -10 });
        say("dealer", "Curses! The boy is right - RUN!", { dy: -6 });
        cue("fanfare", 0.7); fx("GOT HIM!", "rex", "#7dffa0"); shake(0.5); sparkle(actors.dealer.root.getAbsolutePosition().add(new Vector3(0, 3, 0)), "#7dffa0", 22);
        if (actors.dealer) actors.dealer.jumpUntil = performance.now() / 1000 + 1.4;
      } else {
        story.wrong += 1;
        say(id, `Me?! How dare you! I'm innocent!`, { dy: -8 });
        say("snap", "*sniff sniff* ...grrr?", { dx: 60, dy: 10 });
        cue("buzz", 0.6); fx("NOPE!", id, "#ff6b6b"); shake(0.4);
        if (actors[id]) actors[id].shakeUntil = performance.now() / 1000 + 0.8;
      }
      refreshNav(); ctx.scheduler.invalidate();
      return { ok: true, id, correct };
    };
    const restart = () => { story.clues.length = 0; story.questioned.length = 0; story.wrong = 0; story.solved = false; emit("restart", {}); return showPage(0); };

    $(".next").onclick = () => { cue("click", 0.5); next(); }; $(".prev").onclick = () => { cue("click", 0.5); prev(); }; $(".mute").onclick = () => setMuted(!muted);
    this._keys = (e) => {
      const k = String(e.key || "").toLowerCase();
      if (k === "arrowright" || k === " " || k === "enter") { if (e.preventDefault) e.preventDefault(); next(); }
      else if (k === "arrowleft") { prev(); }
      else if (["1", "2", "3"].includes(k)) { const id = ["curator", "guard", "dealer"][Number(k) - 1]; if (pageId() === "cafe") question(id); else if (pageId() === "accuse") accuse(id); }
      else if (k === "r" && story.page === PAGES.length - 1) restart();
      else if (k === "m") setMuted(!muted);
    };
    window.addEventListener("keydown", this._keys);

    // ---------------------------------------------------------------- agent-facing capabilities
    const state = () => ({ page: story.page, pageId: pageId(), title: PAGES[story.page].title, clues: [...story.clues], questioned: [...story.questioned], wrongAccusations: story.wrong, solved: story.solved, canAdvance: ready(), hint: hintFor(), chase: { active: rig.chase.active, progress: +rig.chase.u.toFixed(2), done: rig.chase.done }, hotspots: Object.keys(hotspots).filter((k) => hotspots[k].kind === "clue" && !hotspots[k].found), audio: { muted, recent: audioLog.slice(-6).map((c) => c.cue) }, overlay: !!ctx.isOverlay, card: this._card || null });
    rig.onPounce = () => { cue("thud", 0.85); cue("woof", 0.7); const dp = actors.dealer.root.getAbsolutePosition().add(new Vector3(0, 2.5, 0)); fx("POW!", dp, "#ffb347"); later(() => fx("GRRR!", "snap", "#ffd21f"), 300); sparkle(dp, "#ffb347", 24); shake(0.7); emit("chase.pounce", {}); };
    ctx.registerCapability("getSceneStats", () => ({ meshes: scene.meshes.length, lights: scene.lights.length, materials: scene.materials.length, nodes: scene.transformNodes.length, effectLayers: (scene.effectLayers || []).length }));
    ctx.registerCapability("getAudioState", () => ({
      muted, recent: audioLog.slice(-12).map((c) => c.cue), total: audioLog.length,
      engine: (() => { const ae = scene.getEngine().audioEngine; return ae ? { present: true, unlocked: !!ae.unlocked, contextState: ae.audioContext ? ae.audioContext.state : "none", canUseWebAudio: !!ae.canUseWebAudio } : { present: false }; })(),
      // real engine state of every sound the project has created (loaded? playing?) -- proves playback beyond "a cue was requested"
      sounds: [...(ctx.audio._sounds || new Map()).entries()].map(([name, snd]) => ({ name, ready: !!(snd.isReady && snd.isReady()), playing: !!snd.isPlaying, volume: +(snd.getVolume ? snd.getVolume() : 0).toFixed(2) })),
    }));
    ctx.registerCapability("setMute", (m) => setMuted(m));
    ctx.registerCapability("getComicState", state);
    ctx.registerCapability("goToPage", (i) => showPage(Number(i)));
    ctx.registerCapability("next", next); ctx.registerCapability("prev", prev);
    ctx.registerCapability("inspect", inspect); ctx.registerCapability("question", question); ctx.registerCapability("accuse", accuse);
    ctx.registerCapability("restart", restart);
    ctx.registerCapability("simulateKey", (key) => { window.dispatchEvent(new KeyboardEvent("keydown", { key: String(key), cancelable: true })); return state(); });

    const root = new TransformNode("comicRoot", scene);
    const comicEntity = world.addEntity(new ExperienceSDK.Entity("comic", { mesh: root }));
    comicEntity.setFidelity("illustrative", "fictional story; stylised procedural characters and sets");

    const { definition: comicModule } = await ctx.loadModule("systems/comic");
    const system = comicModule.create(ctx);
    world.installSystem("ComicSystem", system); system.initialize?.(); system.start?.();
    ctx.registerReloadableSystem("systems/comic", "ComicSystem");

    this._api = { story, showPage, setMuted, isMuted: () => muted, clearTimers };
    showPage(0);
    ctx.scheduler.setMode("animated");
    return world;
  }

  // In-place hot reload (runtime.reloadModule {moduleId:"entrypoints/detective-comic"}): the player keeps their place,
  // clues, questioned suspects and sound setting; only the code (scenes, story, art, UI) is swapped.
  serializeState() {
    const a = this._api; if (!a) return null;
    return { page: a.story.page, clues: [...a.story.clues], questioned: [...a.story.questioned], wrong: a.story.wrong, solved: a.story.solved, muted: a.isMuted() };
  }
  restoreState(ctx, st) {
    const a = this._api; if (!a || !st) return;
    a.story.clues.length = 0; a.story.clues.push(...(st.clues || [])); a.story.questioned.length = 0; a.story.questioned.push(...(st.questioned || []));
    a.story.wrong = st.wrong || 0; a.story.solved = !!st.solved;
    if (st.muted) a.setMuted(true);
    a.showPage(st.page || 0);
  }

  async unmount(ctx) {
    this._api?.clearTimers?.();
    if (this._keys) { window.removeEventListener("keydown", this._keys); this._keys = null; }
    clearInterval(this._iv); if (this._unlock) { window.removeEventListener("pointerdown", this._unlock); window.removeEventListener("keydown", this._unlock); }
    try { for (const n of ["noir", "rain", "run"]) ctx?.audio?.stop(n); } catch (_) { /* nothing playing */ }
    if (this._layout) window.removeEventListener("resize", this._layout);
    this._ui?.remove(); this._ui = null;
  }
}

window.__appmageEntryPointClass = DetectiveComicEntryPoint;
