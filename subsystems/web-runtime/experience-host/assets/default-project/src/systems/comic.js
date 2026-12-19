// Reloadable System: per-frame behaviour for the 3D detective comic (camera moves between panels, speech balloons
// that follow their speakers, rain, idle motion, hotspot pulsing, the rooftop chase). It holds no story state --
// everything lives in ctx.comicRig (created by the entrypoint) -- so `runtime.reloadModule {moduleId:
// "systems/comic"}` swaps the animation/camera feel live without losing the player's place or clues.
AppMageExperience.defineModule({
  id: "systems/comic",

  create(ctx) {
    class ComicSystem extends AppMageExperienceSDK.System {
      update() {
        const R = ctx.comicRig;
        if (!R) return;
        const { scene, cam, B, goal, actors, balloons, rain, hotspots, chase } = R;
        const { Vector3, Matrix } = B;
        const dt = Math.min(0.05, scene.getEngine().getDeltaTime() / 1000);
        R.t = (R.t || 0) + dt;

        // --- rooftop chase: culprit runs, Snap and Rex close in, the culprit gives up ---
        if (chase.active) {
          chase.u = Math.min(1, chase.u + dt / chase.seconds);
          const u = chase.u, run = u < 0.9;
          const cx = -14 + 28 * u;
          const place = (name, x, gap0, gap1, bob) => {
            const a = actors[name]; if (!a) return;
            const gap = gap0 + (gap1 - gap0) * Math.min(1, u / 0.88);
            a.root.position.x = cx - gap;
            a.root.position.y = run ? Math.abs(Math.sin(R.t * 11 + bob)) * 0.28 : 0;
          };
          const culprit = actors.dealer;
          if (culprit) { culprit.root.position.x = cx; culprit.root.position.y = run ? Math.abs(Math.sin(R.t * 12)) * 0.3 : 0; culprit.hands && (culprit.hands.visible = !run); }
          place("snap", 0, 5.5, 1.1, 1);
          place("rex", 0, 9, 3.2, 2);
          if (u >= 0.9 && actors.snap) actors.snap.root.position.y = Math.abs(Math.sin(R.t * 6)) * 0.9; // Snap pounces
          if (u >= 0.9 && !chase.pounced) { chase.pounced = true; R.onPounce?.(); }
          if (u >= 1) chase.done = true;
          goal.target = new Vector3(cx - 3, 2.4, 0);
          goal.pos = new Vector3(cx - 1, 4.2, -17);
        }

        // --- camera easing toward the current panel's framing, with a slow handheld drift ---
        const k = Math.min(1, dt * (R.camSpeed || 2.4));
        const sh = R.shake || 0; R.shake = sh > 0.01 ? sh * (1 - Math.min(1, dt * 3.2)) : 0; // impact shake decays quickly
        const drift = new Vector3(Math.sin(R.t * 0.35) * 0.35 + (Math.random() - 0.5) * sh * 2, Math.sin(R.t * 0.27) * 0.2 + (Math.random() - 0.5) * sh * 2, 0);
        cam.setPosition(Vector3.Lerp(cam.position, goal.pos.add(drift), k));
        R.look = R.look ? Vector3.Lerp(R.look, goal.target, k) : goal.target.clone();
        cam.setTarget(R.look);

        // --- characters breathe / bob ---
        for (const name in actors) {
          const a = actors[name];
          if (chase.active && (name === "rex" || name === "snap" || name === "dealer")) continue;
          if (a.root) a.root.position.y = (a.baseY || 0) + Math.sin(R.t * 2 + (a.phase || 0)) * 0.04;
          if (a.tail) a.tail.rotation.z = Math.sin(R.t * 9) * 0.6; // Snap wags
        }

        // --- reactions: wrong-accusation shudder, the culprit's jump ---
        const nowS = performance.now() / 1000;
        for (const name in actors) {
          const a = actors[name];
          if (a.shakeUntil && nowS < a.shakeUntil) a.root.rotation.z = Math.sin(R.t * 70) * 0.12; else if (a.shakeUntil) { a.root.rotation.z = 0; a.shakeUntil = 0; }
          if (a.jumpUntil && nowS < a.jumpUntil && !chase.active) a.root.position.y = (a.baseY || 0) + Math.abs(Math.sin((a.jumpUntil - nowS) * 7)) * 1.4;
        }

        // --- sparkles / confetti ---
        if (R.confetti) {
          R.confettiAcc = (R.confettiAcc || 0) + dt * 30;
          while (R.confettiAcc >= 1) {
            R.confettiAcc -= 1;
            const m = B.MeshBuilder.CreateBox("confetti", { width: 0.28, height: 0.04, depth: 0.18 }, scene);
            const colors = ["#ff5a5a", "#ffd21f", "#4fc3f7", "#7dffa0", "#d96bff"];
            const mat = new B.StandardMaterial("cf", scene); mat.disableLighting = true; mat.diffuseColor = B.Color3.Black(); mat.emissiveColor = B.Color3.FromHexString(colors[Math.floor(Math.random() * colors.length)]);
            m.material = mat; m.isPickable = false; m.position.set(R.look.x + (Math.random() - 0.5) * 22, 14, (Math.random() - 0.5) * 8);
            R.particles.push({ mesh: m, vel: new Vector3((Math.random() - 0.5) * 2, -3 - Math.random() * 3, 0), life: 4.5, life0: 4.5, spin: Math.random() * 6, g: 0, keepScale: true, ownMat: mat });
          }
        }
        for (let i = R.particles.length - 1; i >= 0; i--) {
          const p = R.particles[i];
          p.life -= dt; p.vel.y -= (p.g ?? 12) * dt;
          p.mesh.position.addInPlace(p.vel.scale(dt));
          p.mesh.rotation.x += p.spin * dt; p.mesh.rotation.z += p.spin * 0.6 * dt;
          if (!p.keepScale) p.mesh.scaling.setAll(Math.max(0.05, p.life / (p.life0 || 1)));
          if (p.life <= 0 || p.mesh.isDisposed()) { p.ownMat?.dispose(); p.mesh.dispose(); R.particles.splice(i, 1); }
        }

        // --- rain ---
        for (const d of rain) {
          d.mesh.position.y -= 26 * dt;
          if (d.mesh.position.y < 0) d.mesh.position.y = 22 + Math.random() * 4;
        }

        // --- hotspot pulse + hover highlight ---
        for (const id in hotspots) {
          const h = hotspots[id];
          if (!h.mesh || h.mesh.isDisposed()) continue;
          const hot = R.hover === id;
          const pulse = h.found ? 0 : (1 + Math.sin(R.t * 4 + h.phase) * 0.06);
          h.mesh.scaling.setAll((hot ? 1.18 : 1) * pulse);
          h.mesh.outlineColor = hot ? B.Color3.FromHexString("#ffd21f") : B.Color3.Black();
          h.mesh.outlineWidth = hot ? 0.12 : 0.05;
        }

        // --- speech balloons follow their speakers ---
        const eng = scene.getEngine(), w = eng.getRenderWidth(), h = eng.getRenderHeight();
        const vp = cam.viewport.toGlobal(w, h), M = scene.getTransformMatrix();
        const cr = R.canvasEl ? R.canvasEl.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, right: window.innerWidth }, kx = cr.width / w;
        for (const b of balloons) {
          const a = actors[b.who];
          if (!a || !a.root) continue;
          const wp = a.root.getAbsolutePosition().add(new Vector3(0, a.headY + 0.9, 0));
          const p = Vector3.Project(wp, Matrix.Identity(), M, vp);
          if (p.z > 0 && p.z < 1) {
            b.el.style.display = "block";
            const x = Math.max(cr.left + 150, Math.min(cr.right - 150, cr.left + p.x * kx + (b.dx || 0)));
            b.el.style.left = `${x - cr.left}px`;   // balloons are children of the card: card-relative coordinates
            b.el.style.top = `${Math.max(cr.top + 90, cr.top + p.y * kx - 6 + (b.dy || 0)) - cr.top}px`;
          } else b.el.style.display = "none";
        }
      }
    }
    return new ComicSystem();
  },

  dispose() {},
  serializeState() { return {}; },
  restoreState() {},
});
