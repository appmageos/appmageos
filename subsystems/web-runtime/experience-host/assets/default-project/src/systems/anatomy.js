// Reloadable System: the per-frame life of the human anatomy Experience -- heartbeat, breathing, gut motion, brain glow,
// exploded-view easing, selection / hover outlines, camera focus + turntable, and the organ labels that follow the organs.
// It holds no content state of its own: everything lives in ctx.anatomyRig (created by the entrypoint), so
// `runtime.reloadModule {moduleId: "systems/anatomy"}` changes how the body moves, live, without losing the selection,
// layers or vitals.  (Motion is schematic: organ rates are driven by the vitals sliders, not simulated physiology.)
AppMageExperience.defineModule({
  id: "systems/anatomy",

  create(ctx) {
    class AnatomySystem extends AppMageExperienceSDK.System {
      update() {
        const R = ctx.anatomyRig;
        if (!R || !R.organs) return;
        const { scene, cam, B, organs, vitals } = R;
        const { Vector3, Matrix, Color3 } = B;
        const frameDt = scene.getEngine().getDeltaTime() / 1000;
        const dt = Math.min(0.05, frameDt);              // for easing / camera smoothing (stability)
        const realDt = Math.min(0.5, frameDt);           // for the body's clocks: a heart must beat at its rate even when the scene renders at 8 fps
        R.t = (R.t || 0) + realDt;
        const run = !vitals.paused;

        // ---- heart: "lub-dub" double pulse at the chosen rate ----
        if (run) {
          const prev = Math.floor(R.heartPhase || 0);
          R.heartPhase = (R.heartPhase || 0) + realDt * (vitals.bpm / 60);
          if (Math.floor(R.heartPhase) > prev) R.onBeat?.();
        }
        const p = (R.heartPhase || 0) % 1;
        const bump = (c, w) => Math.exp(-(((p - c) / w) ** 2));
        const pulse = vitals.paused ? 0 : bump(0.1, 0.055) + 0.6 * bump(0.33, 0.05);
        R.pulse = pulse; R.pulsePeak = Math.max(R.pulsePeak || 0, pulse);   // peak since last read: a 45 ms pulse cannot be caught by polling

        // ---- breathing ----
        if (run) {
          const prevB = Math.floor(R.breathPhase || 0);
          R.breathPhase = (R.breathPhase || 0) + realDt * (vitals.breaths / 60);
          if (Math.floor(R.breathPhase) > prevB) R.onBreath?.();
        }
        const breath = vitals.paused ? 0 : 0.5 - 0.5 * Math.cos(2 * Math.PI * (R.breathPhase || 0)); // 0..1, smooth in/out

        // ---- exploded view eases toward the slider ----
        R.explodeNow = (R.explodeNow || 0) + ((vitals.explode || 0) - (R.explodeNow || 0)) * Math.min(1, dt * 5);

        for (const id in organs) {
          const o = organs[id];
          if (!o.pivot) continue;
          o.pivot.setEnabled(o.visible !== false);
          // exploded offset (metres in body space): away from the torso centre, lungs/kidneys sideways, heart forward
          const dir = o.explodeDir || Vector3.Zero();
          o.pivot.position.set(o.center.x + dir.x * R.explodeNow, o.center.y + dir.y * R.explodeNow, o.center.z + dir.z * R.explodeNow);
          // idle scale
          let sx = 1, sy = 1, sz = 1;
          if (o.anim === "heart") { const k = 0.075 * pulse; sx = sy = sz = 1 + k; }
          else if (o.anim === "lungs") { sx = 1 + 0.035 * breath; sy = 1 + 0.07 * breath; sz = 1 + 0.045 * breath; }
          else if (o.anim === "gut") { const w = vitals.paused ? 0 : Math.sin(R.t * 1.4 + (o.phase || 0)); sx = 1 + 0.018 * w; sz = 1 - 0.018 * w; sy = 1 + 0.01 * w; }
          else if (o.anim === "brain") { /* glow only */ }
          o.pivot.scaling.set(sx, sy, sz);
          // glow: heart flashes with each beat, brain shimmers
          if (o.glowMats) {
            for (const m of o.glowMats) {
              if (!m.mat || !m.base) continue;
              let k = 0;
              if (o.anim === "heart") k = 0.55 * pulse;
              else if (o.anim === "brain") k = 0.16 + 0.12 * Math.sin(R.t * 3.1) * Math.sin(R.t * 1.7 + 1);
              const sel = R.selected === id ? 0.18 + 0.08 * Math.sin(R.t * 5) : 0;
              m.mat.emissiveColor = new Color3(m.base.r + k * (o.glow ? o.glow.r : 1) + sel, m.base.g + k * (o.glow ? o.glow.g : 0.2) + sel * 0.9, m.base.b + k * (o.glow ? o.glow.b : 0.2) + sel * 0.4);
            }
          }
          // focus: everything except the selected organ fades to a ghost so the organ behind others is actually visible
          const dimTarget = (R.selected && R.selected !== id) ? 0.1 : 1;
          o.dim = o.dim === undefined ? 1 : o.dim;
          if (Math.abs(o.dim - dimTarget) > 0.005) {
            o.dim += (dimTarget - o.dim) * Math.min(1, dt * 6);
            for (const m of o.meshes) m.visibility = o.dim;
          }
          // selection / hover outline
          const outlined = R.selected === id || R.hover === id;
          if (o.outlined !== outlined || o.outlineKey !== (R.selected === id)) {
            o.outlined = outlined; o.outlineKey = R.selected === id;
            for (const m of o.meshes) { m.renderOutline = outlined; if (outlined) { m.outlineColor = R.selected === id ? Color3.FromHexString("#ffd21f") : Color3.FromHexString("#7fe9ff"); m.outlineWidth = 0.004; } }
          }
        }

        // ---- camera: focus easing + gentle turntable ----
        const k = Math.min(1, dt * 3.2);
        if (R.focus) {
          cam.target = Vector3.Lerp(cam.target, R.focus.target, k);
          cam.radius += (R.focus.radius - cam.radius) * k;
        }
        if (vitals.rotate && !R.userDragging) cam.alpha += dt * 0.22;

        // ---- labels follow organs, and are nudged apart so neighbours in the abdomen do not stack ----
        const eng = scene.getEngine(), w = eng.getRenderWidth(), h = eng.getRenderHeight();
        const vp = cam.viewport.toGlobal(w, h), M = scene.getTransformMatrix();
        const kx = window.innerWidth / w;
        const placed = [];
        for (const id in organs) {
          const o = organs[id];
          if (!o.label) continue;
          if (!vitals.labels || o.visible === false || !o.pivot) { o.label.style.display = "none"; continue; }
          const wp = o.pivot.getAbsolutePosition().add(new Vector3(0, (o.labelLift || 0.07) * R.bodyScale, 0));
          const sp = Vector3.Project(wp, Matrix.Identity(), M, vp);
          if (sp.z > 0 && sp.z < 1) placed.push({ o, id, x: sp.x * kx, y: sp.y * kx });
          else o.label.style.display = "none";
        }
        placed.sort((a, b) => a.y - b.y);
        for (let i = 0; i < placed.length; i++) {                       // push a label down until it clears every label above it
          for (let j = 0; j < i; j++) {
            if (Math.abs(placed[i].x - placed[j].x) < 112 && placed[i].y - placed[j].y < 22) placed[i].y = placed[j].y + 22;
          }
        }
        for (const p of placed) {
          p.o.label.style.display = "block"; p.o.label.style.left = `${p.x}px`; p.o.label.style.top = `${p.y}px`;
          p.o.label.classList.toggle("sel", R.selected === p.id);
        }
      }
    }
    return new AnatomySystem();
  },

  dispose() {},
  serializeState() { return {}; },
  restoreState() {},
});
