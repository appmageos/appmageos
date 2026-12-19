// Reloadable System: the per-frame flight model for the space-flight project (controls, ship pose,
// camera, asteroid lane, lasers, dust, HUD text). It holds NO scene state of its own -- everything lives in
// ctx.flightRig (created by the entrypoint), so `runtime.reloadModule {moduleId: "systems/flight"}` swaps
// the behaviour live (tuning, controls, camera) without restarting the session or losing the ship, score
// or asteroids.
AppMageExperience.defineModule({
  id: "systems/flight",

  create(ctx) {
    class FlightSystem extends AppMageExperienceSDK.System {
      update() {
        const R = ctx.flightRig;
        if (!R) return;
        const { scene, f, keys, fwdOf, MAX_PITCH, fire, Vector3, Color3, MeshBuilder, enemies, bolts, boltMat, hud, torps, ship, flames, flameMat, cam, backdrop, rocks, FIELD, rnd, burst, lasers, laserMat, dust, DUST_R, stats } = R;
        const killEnemy = (e, bonus = 100) => { // fighter destroyed
          if (e.deadUntil) return;
          burst(e.pos); burst(e.pos); f.score += bonus; f.kills += 1; e.hp = 0; e.deadUntil = performance.now() / 1000 + 3.5; e.mesh.setEnabled(false);
          R.message?.("FIGHTER DESTROYED", "#7dffa0");
        };
        const dir = (neg, pos) => (keys.has(pos) ? 1 : 0) - (keys.has(neg) ? 1 : 0);
        const dt = Math.min(0.05, scene.getEngine().getDeltaTime() / 1000);
      // controls
      f.boost = keys.has("shift");
      let fw;
      {
        f.throttle = Math.min(1, Math.max(0.1, f.throttle + dir("s", "w") * 0.6 * dt));
        const target = (30 + f.throttle * 90) * (f.boost ? 2 : 1);
        f.speed += (target - f.speed) * Math.min(1, dt * 1.8);
        const turn = dir("a", "d"), pitchIn = dir("arrowdown", "arrowup") || 0;
        const yawIn = turn + dir("arrowleft", "arrowright");
        f.yaw += yawIn * 1.15 * dt;
        f.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, f.pitch + pitchIn * 0.95 * dt));
        f.bank += (-yawIn * 1.0 - f.bank) * Math.min(1, dt * 4);
        fw = fwdOf(f.yaw, f.pitch);
        f.pos.addInPlace(fw.scale(f.speed * dt));
      }
      if (keys.has(" ")) fire();
      f.cooldown = Math.max(0, f.cooldown - dt);

      // ship pose (the model wrapper replaces entity.mesh when it loads, so always read it fresh)
      const sm = ship.mesh;
      sm.position.copyFrom(f.pos);
      sm.rotation.set(-f.pitch, f.yaw, f.bank);

      // engine flames trail behind the ship
      const right = new Vector3(Math.cos(f.yaw), 0, -Math.sin(f.yaw));
      const flameLen = 1.5 + f.throttle * 3 + (f.boost ? 4 : 0) + Math.random() * 0.5;
      for (const fl of flames) {
        fl.mesh.scaling.set(1, flameLen, 1);
        fl.mesh.position.copyFrom(f.pos.add(right.scale(fl.side * 1.1)).subtract(fw.scale(3.2 + flameLen / 2)));
        fl.mesh.rotation.set(-Math.PI / 2 - f.pitch, f.yaw, 0);
      }
      flameMat.emissiveColor = f.boost ? new Color3(1, 0.65, 0.25) : new Color3(0.35, 0.75, 1);

      // camera
      {
      // Rogue Squadron style trailing camera: it follows the ship's heading with a lag, so in a turn the ship visibly
      // swings across the frame (and the world slides behind it) before the camera catches up and re-centres.
      const aim = f.pos.add(fw.scale(60));
      R.camLook = R.camLook ? Vector3.Lerp(R.camLook, aim, Math.min(1, dt * 2.0)) : aim.clone();
      const back = R.camLook.subtract(f.pos); back.y *= 0.5; back.normalize();
      const camPos = f.pos.subtract(back.scale(15 + f.speed * 0.05)).add(new Vector3(0, 5, 0));
      cam.setPosition(Vector3.Lerp(cam.position, camPos, Math.min(1, dt * 4)));
      cam.setTarget(R.camLook.add(new Vector3(0, 1.5, 0)));
      cam.fov = 0.95 + (f.boost ? 0.18 : 0);
      }

      // planets, sun and the Star Destroyer are fixed in the world: fly at one and it grows, turn around and it shrinks

      // asteroids wrap around the ship; collisions
      for (const r of rocks) {
        r.mesh.rotation.x += r.spin.x * dt; r.mesh.rotation.y += r.spin.y * dt;
        const wp = r.mesh.getAbsolutePosition();
        const d = wp.subtract(f.pos);
        if (d.length() > FIELD * 1.6) {
          // respawn ahead of the ship
          const ahead = fw.scale(FIELD * 1.2).add(new Vector3((rnd() - 0.5) * FIELD, (rnd() - 0.5) * FIELD * 0.6, (rnd() - 0.5) * FIELD));
          r.mesh.position.copyFrom(f.pos.add(ahead));
        } else if (d.length() < r.radius + 2.2) {
          f.speed *= 0.4; f.score = Math.max(0, f.score - 5); burst(f.pos);
          r.mesh.position.addInPlace(d.normalize().scale(r.radius + 6)); // knock the rock clear
        }
      }
      // lasers + sparks
      for (let i = lasers.length - 1; i >= 0; i--) {
        const l = lasers[i];
        l.life -= dt; l.mesh.position.addInPlace(l.vel.scale(dt));
        if (l.spark) l.mesh.scaling.setAll(Math.max(0.05, l.life / 0.6));
        let dead = l.life <= 0;
        if (!dead && !l.spark) {
          for (const e of enemies) {
            if (e.deadUntil || Vector3.Distance(e.pos, l.mesh.position) > 6) continue;
            dead = true; e.hp -= 1; burst(l.mesh.position);
            if (e.hp <= 0) killEnemy(e);
            break;
          }
        }
        if (!dead && !l.spark) {
          for (const r of rocks) {
            if (Vector3.Distance(r.mesh.getAbsolutePosition(), l.mesh.position) < r.radius + 1) {
              burst(l.mesh.position); f.score += 10; dead = true;
              r.mesh.position.copyFrom(f.pos.add(fw.scale(FIELD * 1.3)).add(new Vector3((rnd() - 0.5) * FIELD, (rnd() - 0.5) * FIELD * 0.5, (rnd() - 0.5) * FIELD)));
              break;
            }
          }
        }
        if (dead) { l.mesh.material !== laserMat && l.mesh.material?.dispose(); l.mesh.dispose(); lasers.splice(i, 1); }
      }
      // ---- enemy fighters: circle an attack station around the player, shoot back, respawn -----------
      {
        const now = performance.now() / 1000;
        const { Matrix } = ctx.babylon;
        if (!R.enemiesPlaced) { // first update: stage the squadron far ahead so there is a real approach and dogfight
          for (const e of enemies) { e.pos.copyFrom(f.pos.add(fw.scale(380 + rnd() * 260)).add(new Vector3((rnd() - 0.5) * 360, (rnd() - 0.5) * 160, (rnd() - 0.5) * 360))); e.vel.copyFrom(fw.scale(-40)); }
          R.enemiesPlaced = true;
        }
        let lockTarget = null, lockDist = 1e9, nearest = null, nearestDist = 1e9;
        for (const e of enemies) {
          if (e.deadUntil) {
            if (now < e.deadUntil) continue;
            e.deadUntil = 0; e.hp = 2; e.mesh.setEnabled(true); // respawn out ahead
            e.pos.copyFrom(f.pos.add(fw.scale(420)).add(new Vector3((rnd() - 0.5) * 300, (rnd() - 0.5) * 160, (rnd() - 0.5) * 300)));
          }
          const station = f.pos.add(fw.scale(120)).add(new Vector3(Math.cos(now * 0.5 + e.phase) * 60, Math.sin(now * 0.7 + e.phase) * 35, Math.sin(now * 0.4 + e.phase) * 60));
          const want = station.subtract(e.pos).normalize();
          // Match the player's speed when close (so there is a dogfight to be had, not a fly-by); afterburn to catch up when far.
          const gap = Vector3.Distance(e.pos, f.pos), wantSpeed = Math.max(40, f.speed * 0.85 + Math.max(-25, Math.min(260, (gap - 130) * 0.8)) + (e.speed - 65) * 0.3);
          e.vel = Vector3.Lerp(e.vel, want.scale(wantSpeed), Math.min(1, dt * 2.2));
          e.pos.addInPlace(e.vel.scale(dt));
          e.mesh.position.copyFrom(e.pos);
          e.mesh.lookAt(e.pos.add(e.vel));
          const toPlayer = f.pos.subtract(e.pos), dP = toPlayer.length();
          e.cool -= dt;
          if (dP < 320 && dP > 35 && e.cool <= 0 && Vector3.Dot(toPlayer.normalize(), e.vel.normalize()) > 0.55) {
            e.cool = 2.2 + rnd() * 1.8;
            const m = MeshBuilder.CreateSphere("enemyBolt", { diameter: 1.4, segments: 4 }, scene);
            m.material = boltMat; m.isPickable = false; m.position.copyFrom(e.pos);
            bolts.push({ mesh: m, vel: toPlayer.normalize().scale(170 + f.speed * 0.4), life: 3 });
          }
          if (dP < nearestDist) { nearestDist = dP; nearest = e; }
          if (Vector3.Dot(fw, e.pos.subtract(f.pos)) > 0 && dP < lockDist && dP < 700) { lockDist = dP; lockTarget = e; }
        }
        for (let i = bolts.length - 1; i >= 0; i--) {
          const b = bolts[i];
          b.life -= dt; b.mesh.position.addInPlace(b.vel.scale(dt));
          let gone = b.life <= 0;
          if (!gone && Vector3.Distance(b.mesh.position, f.pos) < 3.4) {
            f.hull = Math.max(0, f.hull - 5); gone = true; burst(f.pos);
            R.message?.("HIT!", "#ff8a80");
          }
          if (gone) { b.mesh.dispose(); bolts.splice(i, 1); }
        }
        if (f.hull <= 0) { // lost the ship: respawn at full hull, small penalty
          f.hull = 100; f.deaths += 1; f.score = Math.max(0, f.score - 100); burst(f.pos); burst(f.pos);
          R.message?.("SHIP DESTROYED - RESPAWNING", "#ff5a4d");
        }
        R.lockTarget = lockTarget; // shared with the torpedo and radar blocks below
        // lock-on bracket and hull bar
        const lock = hud.querySelector("#fh-lock"), hullBar = hud.querySelector("#fh-hull");
        hullBar.style.width = `${f.hull}%`;
        hullBar.style.background = f.hull > 50 ? "linear-gradient(90deg,#2ee6a8,#7dffa0)" : f.hull > 25 ? "#ffb347" : "#ff5a4d";
        if (lockTarget) {
          const eng = scene.getEngine(), w = eng.getRenderWidth(), h = eng.getRenderHeight();
          const p = Vector3.Project(lockTarget.pos, Matrix.Identity(), scene.getTransformMatrix(), cam.viewport.toGlobal(w, h));
          const k = window.innerWidth / w;
          if (p.z > 0 && p.z < 1 && p.x > 0 && p.x < w && p.y > 0 && p.y < h) {
            lock.style.display = "block"; lock.style.left = `${p.x * k}px`; lock.style.top = `${p.y * k}px`;
            hud.querySelector("#fh-lockd").textContent = `${Math.round(lockDist)} m`;
          } else lock.style.display = "none";
        } else lock.style.display = "none";
        // off-screen pointer: an arrow on a ring around the crosshair toward the nearest enemy
        const arrow = hud.querySelector("#fh-arrow");
        const onScreen = lock.style.display === "block";
        if (nearest && !onScreen) {
          const rel = nearest.pos.subtract(f.pos), right = new Vector3(Math.cos(f.yaw), 0, -Math.sin(f.yaw));
          const ang = Math.atan2(rel.y, Vector3.Dot(rel, right)); // 0 = right, +pi/2 = up
          const cx = window.innerWidth / 2, cy = window.innerHeight / 2, rad = Math.min(cx, cy) * 0.55;
          arrow.style.display = "block";
          arrow.style.left = `${cx + Math.cos(ang) * rad}px`; arrow.style.top = `${cy - Math.sin(ang) * rad}px`;
          arrow.style.transform = `translate(-50%,-50%) rotate(${-ang + Math.PI / 2}rad)`;
          arrow.querySelector("span").textContent = `${Math.round(nearestDist)} m`;
        } else arrow.style.display = "none";
      }

      // ---- mission (Rogue Squadron style): objective, outcome, restart ---------------------------------------
      {
        const nowT = performance.now() / 1000;
        const M = R.mission || (R.mission = { objective: "Destroy the TIE squadron", target: 10, state: "active", t0: nowT, maxDeaths: 3, time: 0 });
        if (M.state === "active") {
          M.time = nowT - M.t0;
          if (f.kills >= M.target) { M.state = "complete"; M.finalScore = f.score + Math.max(0, Math.round(300 - M.time)) * 5; }
          else if (f.deaths >= M.maxDeaths) M.state = "failed";
        }
        if (keys.has("r") && !R.prevR && M.state !== "active") { // restart the mission
          f.kills = 0; f.deaths = 0; f.hull = 100; f.score = 0; f.torps = 6; M.state = "active"; M.t0 = nowT; M.time = 0;
          for (const e of enemies) { e.deadUntil = 0; e.hp = 2; e.mesh.setEnabled(true); e.pos.copyFrom(f.pos.add(fw.scale(380 + rnd() * 240)).add(new Vector3((rnd() - 0.5) * 300, (rnd() - 0.5) * 140, (rnd() - 0.5) * 300))); }
        }
        R.prevR = keys.has("r");
        const mm = Math.floor(M.time / 60), ss = String(Math.floor(M.time % 60)).padStart(2, "0");
        hud.querySelector("#fh-mission").innerHTML = `${M.objective.toUpperCase()} &nbsp;<b>${Math.min(f.kills, M.target)}/${M.target}</b> &nbsp;|&nbsp; ${mm}:${ss} &nbsp;|&nbsp; Lives <b>${Math.max(0, M.maxDeaths - f.deaths)}</b>`;
        const banner = hud.querySelector("#fh-banner");
        if (M.state === "active") banner.style.display = "none";
        else {
          banner.style.display = "block";
          banner.innerHTML = M.state === "complete"
            ? `<span style="color:#7dffa0">MISSION COMPLETE</span><div style="font-size:18px;font-weight:500;color:#cfe">Score <b>${M.finalScore}</b> &nbsp; Time ${mm}:${ss}<br>Press R to fly again</div>`
            : `<span style="color:#ff5a4d">MISSION FAILED</span><div style="font-size:18px;font-weight:500;color:#fdd">Press R to try again</div>`;
        }
      }

      // ---- proton torpedoes: B fires one at the locked target; it homes in and destroys a fighter outright ------
      {
        const lockTarget = R.lockTarget;
        if (keys.has("b") && !R.prevB) {
          if (f.torps > 0 && lockTarget && !R.mission.state.startsWith("c")) {
            f.torps -= 1;
            const m = MeshBuilder.CreateSphere("torpedo", { diameter: 1.6, segments: 6 }, scene);
            const tm = R.torpMat || (R.torpMat = (() => { const x = new (ctx.babylon.StandardMaterial)("torpMat", scene); x.disableLighting = true; x.emissiveColor = new Color3(1, 0.7, 0.2); return x; })());
            m.material = tm; m.isPickable = false; m.position.copyFrom(f.pos.add(fw.scale(4)));
            torps.push({ mesh: m, target: lockTarget, vel: fw.scale(f.speed + 150), life: 7 });
            R.message?.("TORPEDO AWAY", "#ffd27a");
          } else R.message?.(f.torps > 0 ? "NO LOCK" : "OUT OF TORPEDOES", "#ffb347");
        }
        R.prevB = keys.has("b");
        for (let i = torps.length - 1; i >= 0; i--) {
          const t = torps[i];
          t.life -= dt;
          if (!t.target.deadUntil) {
            const want = t.target.pos.subtract(t.mesh.position).normalize();
            t.vel = Vector3.Lerp(t.vel.normalizeToNew(), want, Math.min(1, dt * 4)).normalize().scale(330);
          }
          t.mesh.position.addInPlace(t.vel.scale(dt));
          let done = t.life <= 0;
          if (!done && !t.target.deadUntil && Vector3.Distance(t.mesh.position, t.target.pos) < 8) { killEnemy(t.target, 150); burst(t.mesh.position); done = true; }
          if (done) { t.mesh.dispose(); torps.splice(i, 1); }
        }
      }

      // ---- radar: you in the centre facing up; fighters red, planets yellow ------------------------------------
      {
        const lockTarget = R.lockTarget;
        const cv = hud.querySelector("#fh-radar"), g = cv.getContext("2d"), C = 75, RR = 68, K = RR / 700;
        g.clearRect(0, 0, 150, 150);
        g.strokeStyle = "rgba(125,255,200,.35)"; g.lineWidth = 1;
        g.beginPath(); g.arc(C, C, RR, 0, 6.283); g.stroke(); g.beginPath(); g.arc(C, C, RR / 2, 0, 6.283); g.stroke();
        g.beginPath(); g.moveTo(C, C - RR); g.lineTo(C, C + RR); g.moveTo(C - RR, C); g.lineTo(C + RR, C); g.stroke();
        const fwdFlat = new Vector3(Math.sin(f.yaw), 0, Math.cos(f.yaw)), rightFlat = new Vector3(Math.cos(f.yaw), 0, -Math.sin(f.yaw));
        const plot = (pos, color, size, caret) => {
          const rel = pos.subtract(f.pos);
          let x = Vector3.Dot(rel, rightFlat) * K, y = -Vector3.Dot(rel, fwdFlat) * K;
          const d = Math.hypot(x, y); if (d > RR - 3) { x *= (RR - 3) / d; y *= (RR - 3) / d; }
          g.fillStyle = color; g.beginPath(); g.arc(C + x, C + y, size, 0, 6.283); g.fill();
          if (caret && Math.abs(rel.y) > 40) { g.fillRect(C + x - 1, C + y + (rel.y > 0 ? -size - 4 : size + 1), 2, 3); }
        };
        for (const b of R.bodies || []) plot(b.mesh.getAbsolutePosition(), "rgba(255,210,120,.8)", 5, false);
        for (const e of enemies) if (!e.deadUntil) plot(e.pos, e === lockTarget ? "#ffffff" : "#ff5a4d", 3, true);
        g.fillStyle = "#7dffa0"; g.beginPath(); g.moveTo(C, C - 6); g.lineTo(C - 4, C + 4); g.lineTo(C + 4, C + 4); g.closePath(); g.fill();
      }
      // planets are solid: do not fly through them
      for (const b of R.bodies || []) {
        const bp = b.mesh.getAbsolutePosition(), d = f.pos.subtract(bp), dist = d.length();
        if (dist < b.radius + 12) {
          f.pos.copyFrom(bp.add(d.normalize().scale(b.radius + 12))); // solid: slide along the surface, never inside
          const nowT = performance.now() / 1000;
          if (nowT > (R.bodyHitUntil || 0)) { // one bounce per contact, not a penalty every frame
            R.bodyHitUntil = nowT + 1.5; f.speed = Math.max(30, f.speed * 0.5); f.hull = Math.max(0, f.hull - 10);
            R.message?.("PULL UP!", "#ffb347");
          }
        }
      }
      // dust streaks around the ship, stretched along velocity
      for (const d of dust) {
        const rel = d.off.subtract(f.pos);
        const wrap = (v) => ((v + DUST_R) % (2 * DUST_R) + 2 * DUST_R) % (2 * DUST_R) - DUST_R;
        d.mesh.position.set(f.pos.x + wrap(rel.x), f.pos.y + wrap(rel.y), f.pos.z + wrap(rel.z));
        d.mesh.rotation.set(-f.pitch, f.yaw, 0);
        d.mesh.scaling.z = 1 + f.speed * 0.06;
      }
      stats.innerHTML = `Speed <b>${Math.round(f.speed)}</b> u/s${f.boost ? " &nbsp;<b style='color:#ffb347'>AFTERBURNER</b>" : ""}<br>Score <b>${f.score}</b> &nbsp; Kills <b>${f.kills}</b><br>Torpedoes <b>${f.torps}</b>`;
      }
    }
    return new FlightSystem();
  },

  dispose() {},
  serializeState() { return {}; },
  restoreState() {},
});
